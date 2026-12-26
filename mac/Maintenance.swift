import Foundation
import AppKit
import CryptoKit

let releaseVersion = Bundle.main.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String ?? "0.0.0"
let extensionID = "local.sean.NCMCommentRank"
let support = FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0]
    .appendingPathComponent(extensionID,isDirectory:true)

struct RunStatus: Codable {
    var client = ""
    var previous = ""
    var launcher = ""
    var interface = "尚未检测"
    var checked: Date?
    var update = "尚未检查"
    static func read() -> RunStatus {
        guard let data = try? Data(contentsOf:support.appendingPathComponent("status.json")),
              let saved = try? JSONDecoder().decode(Self.self,from:data) else { return RunStatus() }
        return saved
    }
    func save() {
        do {
            try FileManager.default.createDirectory(at:support,withIntermediateDirectories:true)
            try JSONEncoder().encode(self).write(to:support.appendingPathComponent("status.json"),options:.atomic)
        } catch { NSLog("无法保存评论排行状态") }
    }
    mutating func record(_ version:String, launcherVersion:String = releaseVersion) -> Bool {
        let changed = !client.isEmpty && version != client
        if changed { previous = client }
        if version != client || launcherVersion != launcher { checked = nil }
        client = version
        launcher = launcherVersion
        return changed
    }
    func due(at now:Date = Date()) -> Bool {
        guard let last = checked else { return true }
        return last > now || now.timeIntervalSince(last) >= 86400
    }
    var summary:String {
        let before = previous.isEmpty ? "" : "（上次版本 \(previous)）"
        return "增强版 \(releaseVersion)\n网易云音乐 \(client)\(before)\n\(interface)\n\(update)"
    }
}

func clientVersion(_ app:URL) -> String {
    guard let info = Bundle(url:app)?.infoDictionary,
          let version = info["CFBundleShortVersionString"] as? String,
          let build = info["CFBundleVersion"] as? String else { return "未知版本" }
    return "\(version) (\(build))"
}

@MainActor func choose(_ headline:String, _ message:String, _ choices:[String]) -> Int {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let alert = NSAlert()
    if let music = NSWorkspace.shared.urlForApplication(withBundleIdentifier:bundleID) {
        alert.icon = NSWorkspace.shared.icon(forFile:music.path)
    }
    alert.messageText = headline
    alert.informativeText = message
    for label in choices { alert.addButton(withTitle:label) }
    app.activate(ignoringOtherApps:true)
    return alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
}

struct Release: Decodable {
    let tag_name: String
    let draft, prerelease: Bool
    struct Asset: Decodable {
        let name: String
        let id, size: Int
        let digest: String?
    }
    let assets: [Asset]
    var version:String { String(tag_name.dropFirst()) }
    func newer(than installed:String) throws -> Bool {
        func parse(_ text:String) throws -> [Int] {
            let parts = text.components(separatedBy:".")
            guard parts.count == 3 else { throw Failure("版本号格式异常。") }
            return try parts.map {
                guard let value = Int($0), value >= 0, String(value) == $0 else {
                    throw Failure("版本号格式异常。")
                }
                return value
            }
        }
        guard !draft, !prerelease, tag_name.hasPrefix("v") else { return false }
        return try parse(installed).lexicographicallyPrecedes(parse(version))
    }
    func package() throws -> Asset {
        #if arch(arm64)
        let name = "song-by-comments-mac-arm64.zip"
        #else
        let name = "song-by-comments-mac-x86_64.zip"
        #endif
        guard let asset = assets.first(where:{$0.name == name}), asset.id > 0,
              (1...20_000_000).contains(asset.size), asset.digest?.hasPrefix("sha256:") == true else {
            throw Failure("该版本没有可校验的本机安装包。")
        }
        return asset
    }
}

enum Updater {
    static let endpoint = "repos/Emanon4/song-by-comments/releases"
    static let files = FileManager.default
    // Keep the CLI's login in the user's keychain. No token is passed to the web view.
    static func gitHub(_ path:String, binary:Bool = false) throws -> Data {
        guard let gh = ["/opt/homebrew/bin/gh","/usr/local/bin/gh"].first(where:files.isExecutableFile(atPath:)) else {
            throw Failure("未找到 GitHub CLI，请安装 gh 并登录有仓库访问权的账号。")
        }
        let p = Process(), pipe = Pipe()
        p.executableURL = URL(fileURLWithPath:gh)
        p.arguments = ["api","--hostname","github.com",endpoint+path,"-H",
                       binary ? "Accept: application/octet-stream" : "Accept: application/vnd.github+json"]
        var env = ProcessInfo.processInfo.environment
        env["GH_PROMPT_DISABLED"] = "1"
        env["GH_NO_UPDATE_NOTIFIER"] = "1"
        p.environment = env
        p.standardInput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        p.standardOutput = pipe
        try p.run()
        let timeout = DispatchWorkItem { if p.isRunning { p.terminate() } }
        DispatchQueue.global().asyncAfter(deadline:.now() + (binary ? 60 : 15),execute:timeout)
        defer { timeout.cancel() }
        var data = Data()
        while true {
            let chunk = pipe.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            data.append(chunk)
            if data.count > (binary ? 20_000_000 : 2_000_000) {
                p.terminate()
                throw Failure("更新文件超出大小限制。")
            }
        }
        p.waitUntilExit()
        guard p.terminationStatus == 0 else {
            throw Failure("无法访问私有仓库，请检查网络和 GitHub CLI 登录状态。")
        }
        return data
    }
    static func latest() throws -> Release {
        try JSONDecoder().decode(Release.self,from:gitHub("/latest"))
    }
    static func checked(_ path:String, _ args:[String]) throws -> String {
        let p = Process(), pipe = Pipe()
        p.executableURL = URL(fileURLWithPath:path)
        p.arguments = args
        // Dock launches can inherit a C locale. Keep Chinese archive entries intact.
        if path == "/usr/bin/tar" {
            var env = ProcessInfo.processInfo.environment
            env["LC_ALL"] = "en_US.UTF-8"
            p.environment = env
        }
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        try p.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        guard p.terminationStatus == 0 else { throw Failure("安装包验证失败，已保留当前版本。") }
        return String(decoding:data,as:UTF8.self)
    }
    static func verify(_ data:Data, for asset:Release.Asset) throws {
        let digest = SHA256.hash(data:data).map{String(format:"%02x",$0)}.joined()
        guard data.count == asset.size, asset.digest == "sha256:"+digest else {
            throw Failure("下载内容与 GitHub 校验值不符，已取消更新。")
        }
    }
    static func stage(_ data:Data, _ release:Release, at dir:URL) throws -> URL {
        try verify(data,for:release.package())
        let zip = dir.appendingPathComponent("package.zip")
        try data.write(to:zip)
        let name = "网易云音乐·评论排行.app"
        let listing = try checked("/usr/bin/tar",["-tf",zip.path]).split(separator:"\n").map(String.init)
        let details = try checked("/usr/bin/tar",["-tvf",zip.path]).split(separator:"\n")
        guard !listing.isEmpty, listing.count == details.count, listing.count < 200,
              details.allSatisfy({$0.first == "d" || $0.first == "-"}),
              listing.allSatisfy({ $0.hasPrefix(name+"/") && !$0.split(separator:"/").contains("..") }) else {
            throw Failure("安装包目录结构异常。")
        }
        _ = try checked("/usr/bin/ditto",["-x","-k",zip.path,dir.path])
        let app = dir.appendingPathComponent(name)
        guard let bundle = Bundle(url:app), bundle.bundleIdentifier == extensionID,
              bundle.object(forInfoDictionaryKey:"CFBundleShortVersionString") as? String == release.version,
              bundle.executableURL?.lastPathComponent == "NCMCommentRank",
              bundle.url(forResource:"rank",withExtension:"js") != nil else {
            throw Failure("更新包的应用标识、版本或资源不匹配。")
        }
        if let raw = bundle.object(forInfoDictionaryKey:"LSMinimumSystemVersion") as? String {
            let os = ProcessInfo.processInfo.operatingSystemVersion
            let installed = [os.majorVersion,os.minorVersion,os.patchVersion]
            let minimum = raw.split(separator:".").compactMap { Int($0) }
            guard !minimum.isEmpty, !installed.lexicographicallyPrecedes(minimum) else {
                throw Failure("该安装包需要 macOS "+raw+" 或更高版本。")
            }
        }
        _ = try checked("/usr/bin/codesign",["--verify","--strict","--deep",app.path])
        return app
    }
    static func replace(_ current:URL, with next:URL, backups:URL) throws {
        guard let old = Bundle(url:current), old.bundleIdentifier == extensionID,
              (try current.resourceValues(forKeys:[.isSymbolicLinkKey])).isSymbolicLink != true else {
            throw Failure("无法确认现有增强版的位置，已取消安装。")
        }
        // Preserve the optional local Dock icon without redistributing it.
        let resource = "Contents/Resources/163Music.icns"
        let icon = current.appendingPathComponent(resource)
        if files.fileExists(atPath:icon.path) {
            try files.copyItem(at:icon,to:next.appendingPathComponent(resource))
            _ = try checked("/usr/bin/plutil",["-replace","CFBundleIconFile","-string","163Music",
                                              next.appendingPathComponent("Contents/Info.plist").path])
            _ = try checked("/usr/bin/codesign",["--force","--sign","-",next.path])
        }
        _ = try checked("/usr/bin/codesign",["--verify","--strict",next.path])
        try files.createDirectory(at:backups,withIntermediateDirectories:true)
        let saved = backups.appendingPathComponent("previous-"+UUID().uuidString+".backup")
        try files.copyItem(at:current,to:saved)
        do {
            _ = try files.replaceItemAt(current,withItemAt:next,options:.usingNewMetadataOnly)
            _ = try checked("/usr/bin/codesign",["--verify","--strict",current.path])
        } catch {
            if files.fileExists(atPath:current.path) {
                _ = try files.replaceItemAt(current,withItemAt:saved,options:.usingNewMetadataOnly)
            } else { try files.copyItem(at:saved,to:current) }
            throw Failure("未能完成更新，已恢复旧版。")
        }
    }
    static func install(_ release:Release) throws {
        guard try release.newer(than:releaseVersion) else { return }
        let asset = try release.package()
        let data = try gitHub("/assets/\(asset.id)",binary:true)
        let current = Bundle.main.bundleURL
        let temp = try files.url(for:.itemReplacementDirectory,in:.userDomainMask,appropriateFor:current,create:true)
        defer { try? files.removeItem(at:temp) }
        let next = try stage(data,release,at:temp)
        try replace(current,with:next,backups:support.appendingPathComponent("Backups"))
    }
}

@MainActor func checkUpdates(manual:Bool) async {
    var status = RunStatus.read()
    guard manual || status.due() else { return }
    var installing = false
    do {
        let release = try await Task.detached { try Updater.latest() }.value
        let newer = try release.newer(than:releaseVersion)
        status.checked = Date()
        status.update = newer ? "可更新至 "+release.version : "已是最新版本"
        status.save()
        guard newer else {
            if manual { _ = choose(title,status.summary,["好"]) }
            return
        }
        _ = try release.package()
        guard choose("发现评论排行 \(release.version)",
            "当前为 \(releaseVersion)。更新只会替换增强版，正在播放的音乐不受影响。下次完全退出并重开时生效。",
            ["下载并安装","稍后再说"]) == 0 else { return }
        installing = true
        try await Task.detached { try Updater.install(release) }.value
        _ = choose("更新已安装","下次从增强入口启动将使用 \(release.version)。",["好"])
    } catch {
        status.checked = Date()
        status.update = (installing ? "安装未完成 " : "更新检查未完成 ") + error.localizedDescription
        status.save()
        if manual || installing { _ = choose(status.update,error.localizedDescription,["好"]) }
    }
}
