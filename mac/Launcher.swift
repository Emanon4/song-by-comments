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
    _ = NSApplication.shared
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

// Use a short-lived helper only to install the table extension. The helper
// never starts an AppKit application on the normal path.
func attach(to pid: pid_t, port: Int) async throws {
    guard let file = Bundle.main.url(forResource:"rank", withExtension:"js") else {
        throw Failure("未找到评论排行组件。")
    }
    let script = try String(contentsOf:file, encoding:.utf8)
    let deadline = Date().addingTimeInterval(25)
    var last = "客户端未开放本机页面。"
    while Date() < deadline {
        if kill(pid, 0) != 0 { return }
        if try listening(pid,port), try portOf(pid) == port,
           NSRunningApplication(processIdentifier:pid)?.bundleIdentifier == bundleID {
            do {
                if try await connect(port,script) { return }
                last = "未找到主界面。"
            } catch { last = error.localizedDescription }
        }
        try await Task.sleep(nanoseconds:350_000_000)
    }
    throw Failure("评论列未加载。"+last+" 请退出网易云音乐后重试。")
}

@MainActor func start() async throws {
    let args = CommandLine.arguments
    if args.count == 4 && args[1] == "--prepare" {
        // The client does not reap children it did not create. Let launchd
        // adopt the short-lived attachment worker before replacing this process.
        let worker = Process()
        worker.executableURL = Bundle.main.executableURL
        worker.arguments = ["--attach", args[2], args[3]]
        try worker.run()
        return
    }
    if args.count == 4 && args[1] == "--attach" {
        guard let pid = pid_t(args[2]), pid > 1, let port = Int(args[3]),
              (49152...65534).contains(port) else { return }
        try await attach(to:pid, port:port)
        return
    }
    if let running = NSRunningApplication.runningApplications(withBundleIdentifier:bundleID).first {
        if let port = try portOf(running.processIdentifier) {
            running.activate(options:[])
            try await attach(to:running.processIdentifier, port:port)
            return
        }
        guard dialog("网易云音乐正以普通模式运行。重新打开将中断当前播放。",confirm:true) else { return }
        guard running.terminate() else { throw Failure("无法退出普通版网易云音乐。") }
        for _ in 0..<60 where !running.isTerminated { try await Task.sleep(nanoseconds:200_000_000) }
        guard running.isTerminated else { throw Failure("客户端尚未退出，请稍后重试。") }
    }

    guard let target = NSWorkspace.shared.urlForApplication(withBundleIdentifier:bundleID),
          let player = Bundle(url:target)?.executableURL, player.lastPathComponent == "NeteaseMusic",
          let launcher = Bundle.main.executableURL,
          Bundle.main.url(forResource:"rank",withExtension:"js") != nil else {
        throw Failure("未找到网易云音乐或评论排行组件。")
    }
    let port = Int.random(in:49152...65534)
    let helper = Process()
    helper.executableURL = launcher
    helper.arguments = ["--prepare", String(getpid()), String(port)]
    try helper.run()
    helper.waitUntilExit()
    guard helper.terminationStatus == 0 else { throw Failure("评论组件启动失败。") }

    // Replace the launcher in place so the original Dock launch, foreground
    // process and player share one PID. No change to the signed client bundle.
    let parameters = [player.path, "--remote-debugging-address=127.0.0.1",
                      "--remote-debugging-port=\(port)"]
    var argv = parameters.map { strdup($0) } + [nil]
    defer { for arg in argv { free(arg) } }
    execv(player.path, &argv)
    let reason = String(cString:strerror(errno))
    throw Failure("网易云音乐启动失败。"+reason)
}

Task { @MainActor in
    do { try await start() }
    catch {
        FileHandle.standardError.write(Data((error.localizedDescription+"\n").utf8))
        _ = dialog(error.localizedDescription)
        exit(1)
    }
    exit(0)
}
RunLoop.main.run()
