import AppKit
import Foundation

let bundleID = "com.netease.163music"
let title = "网易云音乐 · 评论排行"
let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.httpCookieStorage = nil
    configuration.urlCache = nil
    configuration.timeoutIntervalForRequest = 2
    configuration.timeoutIntervalForResource = 8
    return URLSession(configuration: configuration)
}()

struct Failure: LocalizedError {
    let text: String
    init(_ text: String) { self.text = text }
    var errorDescription: String? { text }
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
func connect(_ port: Int, _ script: String) async throws -> String? {
    let http = URL(string:"http://127.0.0.1:\(port)/json/list")!
    let (data, _) = try await session.data(from: http)
    let pages = try JSONDecoder().decode([Page].self, from: data)
    guard let page = pages.first(where: {
        $0.type == "page" && $0.url.split(whereSeparator: { $0 == "#" || $0 == "?" }).first == "orpheus://orpheus/app.html"
    }), let address = page.webSocketDebuggerUrl, let url = URL(string:address),
          url.host == "127.0.0.1", url.port == port, url.scheme == "ws",
          url.path.hasPrefix("/devtools/page/") else { return nil }
    let sock = session.webSocketTask(with: url)
    sock.resume()
    defer { sock.cancel(with:.normalClosure,reason:nil) }
    let timeout = Task {
        try await Task.sleep(nanoseconds: 13_000_000_000)
        sock.cancel(with: .goingAway, reason:nil)
    }
    defer { timeout.cancel() }
    let message: [String:Any] = ["id":1, "method":"Runtime.evaluate",
        "params":["expression":"document.readyState === 'complete' && document.body && " + script,"returnByValue":true,"awaitPromise":true]]
    let payload = try JSONSerialization.data(withJSONObject:message)
    try await sock.send(.string(String(decoding:payload,as:UTF8.self)))
    while case .string(let text) = try await sock.receive() {
        guard let obj = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String:Any],
              obj["id"] as? Int == 1 else { continue }
        let response = obj["result"] as? [String:Any]
        let inner = response?["result"] as? [String:Any]
        if response?["exceptionDetails"] != nil { throw Failure("客户端页面初始化失败，请检查客户端版本。") }
        return inner?["value"] as? String
    }
    return nil
}

// Use a short-lived helper only to install the table extension. The helper
// never starts an AppKit application on the normal path.
func attach(to pid: pid_t, port: Int, version:String, changed:Bool) async throws -> String {
    guard let file = Bundle.main.url(forResource:"rank", withExtension:"js") else {
        throw Failure("未找到评论排行组件。")
    }
    let source = try String(contentsOf:file, encoding:.utf8)
    let label = String(decoding:try JSONEncoder().encode(version),as:UTF8.self)
    let script = """
    (async () => {
      const result = \(source)
      const ext = window.__seanNcmRank;
      if (result !== '\(releaseVersion)' || !ext?.startup) return 'failed';
      return await ext.startup(\(label), \(changed));
    })()
    """
    let deadline = Date().addingTimeInterval(25)
    var last = "客户端未开放本机页面。"
    while Date() < deadline {
        if kill(pid, 0) != 0 { return "客户端已退出" }
        if try listening(pid,port), try portOf(pid) == port,
           NSRunningApplication(processIdentifier:pid)?.bundleIdentifier == bundleID {
            do {
                if let result = try await connect(port,script) {
                    switch result {
                    case "ok": return "评论接口正常，列表自检见评论列右键菜单"
                    case "offline": return "评论接口不可用，优先使用已有数据"
                    default: throw Failure("增强组件不兼容，已保留普通播放。")
                    }
                }
                last = "客户端主界面尚未就绪。"
            } catch { last = error.localizedDescription }
        }
        try await Task.sleep(nanoseconds:350_000_000)
    }
    throw Failure("评论列未加载。"+last+" 可继续使用原版功能。")
}

@MainActor func maintain(pid:pid_t, port:Int) async {
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:bundleID) else { return }
    var status = RunStatus.read()
    let changed = status.record(clientVersion(url))
    status.interface = "正在检查评论组件"
    status.save()
    do { status.interface = try await attach(to:pid,port:port,version:status.client,changed:changed) }
    catch {
        status.interface = "增强模式不可用，保留原版播放 " + error.localizedDescription
        status.save()
        if kill(pid,0) == 0 { _ = choose("增强模式不可用，保留原版播放",error.localizedDescription,["好"]) }
    }
    status.save()
    if kill(pid,0) == 0 { await checkUpdates(manual:false) }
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
        await maintain(pid:pid,port:port)
        return
    }
    if args.contains("--check-updates") {
        await checkUpdates(manual:true)
        return
    }
    if args.contains("--maintenance") || NSEvent.modifierFlags.contains(.option) {
        let response = choose("评论排行 · 维护",RunStatus.read().summary,
            ["检查更新","普通启动","继续增强启动","取消"])
        switch response {
        case 0: await checkUpdates(manual:true); return
        case 1:
            guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier:bundleID) else {
                throw Failure("未找到网易云音乐。")
            }
            _ = try await NSWorkspace.shared.openApplication(at:url,configuration:NSWorkspace.OpenConfiguration())
            return
        case 2: break
        default: return
        }
    }
    if let running = NSRunningApplication.runningApplications(withBundleIdentifier:bundleID).first {
        if let port = try portOf(running.processIdentifier) {
            running.activate(options:[])
            await maintain(pid:running.processIdentifier,port:port)
            return
        }
        guard choose(title,"网易云音乐正以普通模式运行。重新打开将中断当前播放。",["退出并重新打开","取消"]) == 0 else { return }
        guard running.terminate() else { throw Failure("无法退出普通版网易云音乐。") }
        for _ in 0..<60 where !running.isTerminated { try await Task.sleep(nanoseconds:200_000_000) }
        guard running.isTerminated else { throw Failure("客户端尚未退出，请稍后重试。") }
    }

    guard let target = NSWorkspace.shared.urlForApplication(withBundleIdentifier:bundleID) else {
        throw Failure("未找到网易云音乐。")
    }
    func plainLaunch() async throws {
        var status = RunStatus.read()
        _ = status.record(clientVersion(target))
        status.interface = "增强组件不可用，已切换普通模式"
        status.save()
        _ = try await NSWorkspace.shared.openApplication(at:target,configuration:NSWorkspace.OpenConfiguration())
        await checkUpdates(manual:false)
    }
    guard let player = Bundle(url:target)?.executableURL, player.lastPathComponent == "NeteaseMusic",
          let launcher = Bundle.main.executableURL,
          Bundle.main.url(forResource:"rank",withExtension:"js") != nil else {
        try await plainLaunch()
        return
    }
    let port = Int.random(in:49152...65534)
    let helper = Process()
    helper.executableURL = launcher
    helper.arguments = ["--prepare", String(getpid()), String(port)]
    do {
        try helper.run()
        helper.waitUntilExit()
        guard helper.terminationStatus == 0 else { throw Failure("评论组件启动失败。") }
    } catch {
        try await plainLaunch()
        return
    }

    // Replace the launcher in place so the original Dock launch, foreground
    // process and player share one PID. No change to the signed client bundle.
    let parameters = [player.path, "--remote-debugging-address=127.0.0.1",
                      "--remote-debugging-port=\(port)"]
    var argv = parameters.map { strdup($0) } + [nil]
    defer { for arg in argv { free(arg) } }
    execv(player.path, &argv)
    try await plainLaunch()
}

#if !TESTING
@main struct Launcher {
    @MainActor static func main() {
        Task { @MainActor in
            do { try await start() }
            catch {
                FileHandle.standardError.write(Data((error.localizedDescription+"\n").utf8))
                _ = choose(title,error.localizedDescription,["好"])
                exit(1)
            }
            exit(0)
        }
        RunLoop.main.run()
    }
}
#endif
