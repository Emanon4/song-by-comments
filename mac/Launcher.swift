import AppKit
import Foundation

let bundleID = "com.netease.163music"
let title = "网易云音乐 · 评论排行"
let configuration = URLSessionConfiguration.ephemeral
configuration.httpShouldSetCookies = false
configuration.httpCookieStorage = nil
configuration.urlCache = nil
configuration.timeoutIntervalForRequest = 2
configuration.timeoutIntervalForResource = 8
let session = URLSession(configuration: configuration)

struct Failure: LocalizedError {
    let text: String
    init(_ text: String) { self.text = text }
    var errorDescription: String? { text }
}
@MainActor func dialog(_ message: String, confirm: Bool = false) -> Bool {
    let box = NSAlert()
    box.messageText = title
    box.informativeText = message
    box.addButton(withTitle: confirm ? "退出并重新打开" : "好")
    if confirm { box.addButton(withTitle: "取消") }
    NSApp.activate(ignoringOtherApps: true)
    return box.runModal() == .alertFirstButtonReturn
}

func processText(_ path: String, _ arguments: [String]) throws -> String {
    let pipe = Pipe()
    let p = Process()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = arguments
    p.standardOutput = pipe
    try p.run()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return String(decoding: data, as: UTF8.self)
}

func portOf(_ pid: pid_t) throws -> Int? {
    let args = try processText("/bin/ps", ["-p", String(pid), "-o", "args="])
    let prefix = "--remote-debugging-port="
    guard let arg = args.split(whereSeparator: { $0.isWhitespace }).first(where: { $0.hasPrefix(prefix) })
    else { return nil }
    return Int(arg.dropFirst(prefix.count))
}
func listening(_ pid: pid_t, _ port: Int) throws -> Bool {
    let result = try processText("/usr/sbin/lsof",
        ["-nP", "-a", "-p", String(pid), "-iTCP:\(port)", "-sTCP:LISTEN", "-Fn"])
    let addresses = result.split(separator:"\n").filter { $0.hasPrefix("n") }
    return !addresses.isEmpty && addresses.allSatisfy { $0 == "n127.0.0.1:\(port)" }
}
struct Page: Decodable {
    let type: String
    let url: String
    let webSocketDebuggerUrl: String?
}
func connect(_ port: Int, _ script: String) async throws -> Bool {
    let http = URL(string:"http://127.0.0.1:\(port)/json/list")!
    let (data, _) = try await session.data(from: http)
    let pages = try JSONDecoder().decode([Page].self, from: data)
    guard let page = pages.first(where: {
        $0.type == "page" && $0.url.split(whereSeparator: { $0 == "#" || $0 == "?" }).first == "orpheus://orpheus/app.html"
    }), let address = page.webSocketDebuggerUrl, let url = URL(string:address),
          url.host == "127.0.0.1", url.port == port, url.scheme == "ws",
          url.path.hasPrefix("/devtools/page/") else { return false }
    let sock = session.webSocketTask(with: url)
    sock.resume()
    defer { sock.cancel(with:.normalClosure,reason:nil) }
    let timeout = Task {
        try await Task.sleep(nanoseconds: 4_000_000_000)
        sock.cancel(with: .goingAway, reason:nil)
    }
    defer { timeout.cancel() }
    let message: [String:Any] = ["id":1, "method":"Runtime.evaluate",
        "params":["expression":"document.body && " + script,"returnByValue":true]]
    let payload = try JSONSerialization.data(withJSONObject:message)
    try await sock.send(.string(String(decoding:payload,as:UTF8.self)))
    while case .string(let text) = try await sock.receive() {
        guard let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String:Any],
              obj["id"] as? Int == 1 else { continue }
        let response = obj["result"] as? [String:Any]
        let inner = response?["result"] as? [String:Any]
        if response?["exceptionDetails"] != nil { throw Failure("客户端页面初始化失败，请检查客户端版本。") }
        return inner?["value"] as? String != nil
    }
    return false
}
@MainActor func launch() async throws -> NSRunningApplication? {
    guard let target = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID),
          let file = Bundle.main.url(forResource:"rank",withExtension:"js") else {
        throw Failure("未找到网易云音乐或评论排行组件。")
    }
    let script = try String(contentsOf:file, encoding:.utf8)
    var app = NSRunningApplication.runningApplications(withBundleIdentifier:bundleID).first
    var port: Int?
    if let running = app {
        port = try portOf(running.processIdentifier)
        if port == nil {
            guard dialog("网易云音乐正以普通模式运行。启用评论排行需要重新打开客户端，当前播放会中断。", confirm:true) else { return nil }
            running.terminate()
            for _ in 0..<60 where !running.isTerminated { try await Task.sleep(nanoseconds:200_000_000) }
            guard running.isTerminated else { throw Failure("客户端尚未退出。请完成当前操作后重试。") }
            app = nil
        }
    }
    if app == nil {
        let chosen = Int.random(in:49152...65534)
        port = chosen
        let config = NSWorkspace.OpenConfiguration()
        config.arguments = ["--remote-debugging-address=127.0.0.1","--remote-debugging-port=\(chosen)"]
        app = try await NSWorkspace.shared.openApplication(at:target, configuration:config)
    }
    guard let app, let port else { throw Failure("启动失败。") }
    app.activate(options:[])
    let deadline = Date().addingTimeInterval(25)
    var last = "客户端未开放本机页面。"
    while Date() < deadline && !app.isTerminated {
        if try listening(app.processIdentifier, port) {
            do {
                if try await connect(port, script) { return app }
                last = "未找到主界面。"
            } catch { last = error.localizedDescription }
        }
        try await Task.sleep(nanoseconds:350_000_000)
    }
    throw Failure("评论列未加载。"+last+" 可退出网易云音乐后重试。")
}

// The pinned Dock item lives exactly as long as the enhanced client.
// NSWorkspace delivers exit events without a polling loop or an open socket.
@MainActor final class DockController: NSObject, NSApplicationDelegate {
    private var client: NSRunningApplication?
    private var attaching = false
    private var quitting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector:#selector(clientExited(_:)),
            name:NSWorkspace.didTerminateApplicationNotification, object:nil)
        attach()
    }

    private func attach() {
        guard !attaching, !quitting else { return }
        attaching = true
        Task { @MainActor in
            defer { attaching = false }
            do {
                guard let running = try await launch(), !running.isTerminated else {
                    NSApp.terminate(nil)
                    return
                }
                client = running
                running.activate(options:[])
            } catch {
                FileHandle.standardError.write(Data((error.localizedDescription+"\n").utf8))
                _ = dialog(error.localizedDescription)
                if client == nil || client?.isTerminated == true { NSApp.terminate(nil) }
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard let client, !client.isTerminated, !attaching, !quitting else { return false }
        // Send the standard reopen event as well, so a closed player window returns.
        if let url = client.bundleURL {
            let config = NSWorkspace.OpenConfiguration()
            config.createsNewApplicationInstance = false
            NSWorkspace.shared.openApplication(at:url, configuration:config, completionHandler:nil)
        }
        attach()
        return false
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard !attaching, !quitting, let client, !client.isTerminated else { return }
        client.activate(options:[])
    }

    @objc private func clientExited(_ note: Notification) {
        guard let exited = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
              exited.processIdentifier == client?.processIdentifier else { return }
        client = nil
        if quitting { NSApp.reply(toApplicationShouldTerminate:true) }
        else { NSApp.terminate(nil) }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let client, !client.isTerminated else { return .terminateNow }
        if quitting { return .terminateLater }
        guard client.terminate() else { return .terminateCancel }
        quitting = true
        // A cancelled quit in the music app should leave the Dock item active.
        Task { @MainActor in
            try? await Task.sleep(nanoseconds:12_000_000_000)
            guard quitting else { return }
            quitting = false
            NSApp.reply(toApplicationShouldTerminate:client.isTerminated)
        }
        return .terminateLater
    }
}

let application = NSApplication.shared
let controller = MainActor.assumeIsolated { DockController() }
application.delegate = controller
application.setActivationPolicy(.regular)
application.run()
