// Michelle launcher: the process that launchd starts, and the target of macOS privacy (TCC) grants.
// It starts Node.js as a child with posix_spawn, relays SIGTERM/SIGINT, and exits with the child's status.
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("Michelle launcher: \(message)\n".utf8))
    exit(78)
}

let env = ProcessInfo.processInfo.environment
let home = NSHomeDirectory()
let requiredNodeMajor = 24

/// Reads nodePath and serverEntry (both optional) from a launcher.json file.
func readSettingsFile(_ path: String) -> (node: String?, entry: String?) {
    guard let data = FileManager.default.contents(atPath: path),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return (nil, nil) }
    return (obj["nodePath"] as? String, obj["serverEntry"] as? String)
}

/// Runs a program and returns its trimmed standard output, or nil when it cannot run or exits non-zero.
func output(of path: String, _ arguments: [String]) -> String? {
    let p = Process()
    let pipe = Pipe()
    p.executableURL = URL(fileURLWithPath: path)
    p.arguments = arguments
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    guard (try? p.run()) != nil else { return nil }
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    guard p.terminationStatus == 0 else { return nil }
    return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Major version of the Node.js binary at path, or nil when it is missing or does not run.
func nodeMajor(_ path: String) -> Int? {
    guard FileManager.default.isExecutableFile(atPath: path),
          let version = output(of: path, ["-p", "process.versions.node"]) else { return nil }
    return Int(version.split(separator: ".").first ?? "")
}

/// Finds a Node.js of at least the required major version in the usual install locations of a user.
func discoverNode() -> String? {
    let nvmRoot = home + "/.nvm/versions/node"
    let nvm = ((try? FileManager.default.contentsOfDirectory(atPath: nvmRoot)) ?? [])
        .sorted { $0.compare($1, options: .numeric) == .orderedDescending }
        .map { "\(nvmRoot)/\($0)/bin/node" }
    let fixed = ["/opt/homebrew/bin/node", "/usr/local/bin/node", home + "/.volta/bin/node"]
    let shims = [home + "/.local/share/fnm/aliases/default/bin/node", home + "/.asdf/shims/node",
                 home + "/.local/share/mise/shims/node"]
    for path in fixed + nvm + shims where (nodeMajor(path) ?? 0) >= requiredNodeMajor { return path }
    // Last resort: ask a login shell, which sees the PATH that Terminal sees.
    if let found = output(of: "/bin/zsh", ["-l", "-c", "command -v node"])?.split(separator: "\n").last,
       (nodeMajor(String(found)) ?? 0) >= requiredNodeMajor { return String(found) }
    return nil
}

/// Settings in order of precedence: environment, the user's launcher.json, the bundled launcher.json, defaults.
func loadSettings() -> (node: String?, entry: String) {
    let user = readSettingsFile(userSettingsPath)
    let bundled = Bundle.main.url(forResource: "launcher", withExtension: "json")
        .map { readSettingsFile($0.path) } ?? (node: nil, entry: nil)
    let node = [env["MICHELLE_NODE"], user.node, bundled.node].compactMap { $0 }.first { !$0.isEmpty }
    let entry = [env["MICHELLE_SERVER_ENTRY"], user.entry, bundled.entry].compactMap { $0 }.first { !$0.isEmpty }
        ?? Bundle.main.bundlePath + "/Contents/Resources/app/dist/src/main.js"
    return (node, entry)
}

let userSettingsPath = home + "/Library/Application Support/Michelle/launcher.json"

/// Log directory: ~/Library/Logs/Michelle (MICHELLE_LOG_DIR overrides it, used for tests).
let logDir: String = env["MICHELLE_LOG_DIR"] ?? home + "/Library/Logs/Michelle"

func appendLog(_ line: String) {
    try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
    let path = (logDir as NSString).appendingPathComponent("launcher.log")
    let stamp = ISO8601DateFormatter().string(from: Date())
    let data = Data("\(stamp) \(line)\n".utf8)
    if let h = FileHandle(forWritingAtPath: path) {
        h.seekToEndOfFile(); h.write(data); try? h.close()
    } else {
        FileManager.default.createFile(atPath: path, contents: data)
    }
}

/// Shows a macOS notification via osascript, at most once per hour per reason (state file in the log dir).
/// Failures are only logged.
func notifyOnce(key: String, body: String) {
    let statePath = (logDir as NSString).appendingPathComponent("launcher-notify.json")
    var state = (try? Data(contentsOf: URL(fileURLWithPath: statePath)))
        .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Double] } ?? [:]
    let now = Date().timeIntervalSince1970
    if let last = state[key], now - last < 3600 { return }
    state[key] = now
    if let d = try? JSONSerialization.data(withJSONObject: state) { try? d.write(to: URL(fileURLWithPath: statePath)) }
    // Pass text as argv, not interpolated into the script, so no AppleScript escaping is needed.
    let script = "on run argv\ndisplay notification (item 1 of argv) with title \"Michelle\"\nend run"
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    p.arguments = ["-e", script, body]
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do { try p.run(); p.waitUntilExit() } catch { appendLog("notification failed: \(error)") }
    if p.terminationStatus != 0 { appendLog("notification failed: osascript exit \(p.terminationStatus)") }
}

/// Logs, notifies (rate-limited), waits so launchd does not restart in a tight loop, then exits non-zero.
func failStartup(key: String, message: String) -> Never {
    let hint = "Set it in ~/Library/Application Support/Michelle/launcher.json "
        + "or rebuild the app with scripts/build-app.sh."
    appendLog("ERROR \(message) \(hint)")
    FileHandle.standardError.write(Data("Michelle launcher: \(message) \(hint)\n".utf8))
    notifyOnce(key: key, body: "\(message) \(hint) See ~/Library/Logs/Michelle/launcher.log")
    let delay = Double(env["MICHELLE_FAIL_DELAY"] ?? "") ?? 50
    if delay > 0 { Thread.sleep(forTimeInterval: delay) }
    exit(78)
}

let settings = loadSettings()
var nodePath = settings.node
if nodePath == nil {
    nodePath = discoverNode()
    if nodePath == nil {
        failStartup(key: "node", message: "Node.js \(requiredNodeMajor) or later was not found; "
            + "install it or set nodePath.")
    }
}
guard let node = nodePath, FileManager.default.isExecutableFile(atPath: node) else {
    failStartup(key: "node", message: "nodePath not found or not executable: \(nodePath ?? "").")
}
guard FileManager.default.fileExists(atPath: settings.entry) else {
    failStartup(key: "entry", message: "serverEntry not found: \(settings.entry).")
}

var childPid: pid_t = 0
let args = [node, settings.entry] + Array(CommandLine.arguments.dropFirst())
var cArgs: [UnsafeMutablePointer<CChar>?] = args.map { strdup($0) }
cArgs.append(nil)

let rc = posix_spawn(&childPid, node, nil, nil, cArgs, environ)
if rc != 0 { fail("posix_spawn failed: \(String(cString: strerror(rc)))") }

// Relay termination signals to the child.
var sources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { kill(childPid, sig) }
    src.resume()
    sources.append(src)
}

// Wait for the child on a background queue, then exit with its status.
DispatchQueue.global().async {
    var status: Int32 = 0
    while waitpid(childPid, &status, 0) == -1 && errno == EINTR {}
    if (status & 0x7f) == 0 {
        exit((status >> 8) & 0xff)          // normal exit
    } else {
        exit(128 + (status & 0x7f))         // killed by a signal
    }
}
dispatchMain()
