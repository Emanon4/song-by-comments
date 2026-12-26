import Foundation
import CryptoKit

@main struct MaintenanceTests {
    static func main() throws {
        let files = FileManager.default
        let sandbox = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try files.createDirectory(at:sandbox,withIntermediateDirectories:true)
        defer { try? files.removeItem(at:sandbox) }

        var status = RunStatus()
        let first = status.record("3.1.15 (3480)",launcherVersion:"1.3.0")
        precondition(!first && status.due())
        status.checked = Date()
        precondition(!status.due() && status.due(at:Date().addingTimeInterval(86401)))
        let changed = status.record("3.1.15 (3481)",launcherVersion:"1.3.0")
        precondition(changed && status.previous == "3.1.15 (3480)" && status.due())
        let newer = Release(tag_name:"v1.10.0",draft:false,prerelease:false,assets:[])
        let higher = try newer.newer(than:"1.9.9")
        let older = try newer.newer(than:"2.0.0")
        let equal = try newer.newer(than:"1.10.0")
        let beta = try Release(tag_name:"v2.0.0",draft:false,prerelease:true,assets:[]).newer(than:"1.0.0")
        precondition(higher && !older && !equal && !beta)
        print("PASS  client build changes, daily interval, numeric version order, stable releases only")

        let zip = URL(fileURLWithPath:CommandLine.arguments[1])
        let data = try Data(contentsOf:zip)
        let digest = SHA256.hash(data:data).map{String(format:"%02x",$0)}.joined()
        let asset = Release.Asset(name:zip.lastPathComponent,id:123,size:data.count,digest:"sha256:"+digest)
        let release = Release(tag_name:"v1.3.2",draft:false,prerelease:false,assets:[asset])
        let upgrade = try release.newer(than:"1.3.1")
        precondition(upgrade)
        var damaged = data
        damaged[0] ^= 1
        do {
            try Updater.verify(damaged,for:asset)
            fatalError("corrupt download accepted")
        } catch is Failure {}
        let bad = Release(tag_name:"v9.9.9",draft:false,prerelease:false,assets:[asset])
        let mismatch = sandbox.appendingPathComponent("mismatch")
        try files.createDirectory(at:mismatch,withIntermediateDirectories:true)
        do {
            _ = try Updater.stage(data,bad,at:mismatch)
            fatalError("wrong version accepted")
        } catch is Failure {}
        print("PASS  rejected corrupt bytes and mismatched bundle version")

        let app = sandbox.appendingPathComponent("Current.app")
        let backups = sandbox.appendingPathComponent("backups")
        let installed = URL(fileURLWithPath:CommandLine.arguments[2])
        try files.copyItem(at:installed,to:app)
        if CommandLine.arguments.contains("--github") {
            let latest = try Updater.latest()
            let package = try latest.package()
            let bytes = try Updater.gitHub("/assets/\(package.id)",binary:true)
            let downloaded = sandbox.appendingPathComponent("github")
            try files.createDirectory(at:downloaded,withIntermediateDirectories:true)
            _ = try Updater.stage(bytes,latest,at:downloaded)
            print("PASS  private GitHub metadata, asset download and verification",latest.tag_name)
        }
        let next = try Updater.stage(data,release,at:sandbox)
        let old = try Data(contentsOf:app.appendingPathComponent("Contents/Info.plist"))
        try Updater.replace(app,with:next,backups:backups)
        let kept = try files.contentsOfDirectory(at:backups,includingPropertiesForKeys:nil)
        precondition(kept.count == 1)
        let backup = try Data(contentsOf:kept[0].appendingPathComponent("Contents/Info.plist"))
        precondition(old == backup)
        let version = try Updater.checked("/usr/bin/plutil",["-extract","CFBundleShortVersionString","raw","-o","-",app.appendingPathComponent("Contents/Info.plist").path])
        precondition(version.trimmingCharacters(in:.whitespacesAndNewlines) == release.version)
        print("PASS  staged update, signature check, local icon retention and backup in temporary directory")
    }
}
