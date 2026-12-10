import Cocoa
import WebKit

// The native shell owns only its child engine. Source permissions remain in the engine.
final class Companion: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply, NSMenuItemValidation {
    var window: NSWindow!
    var mcpWindowBusy = false
    var mcpConnections: MCPConnectionsWindow?
    var web: WKWebView!
    var engine: Process?
    var output: Pipe?
    var lifetime: Pipe?
    var centralReviewBusy = false
    var enrollmentReviewBusy = false
    var cdDeviceReviewBusy = false
    var workflowIdentityReviewBusy = false
    var gatewayReviewBusy = false
    var workflowOnboarding: NativeWalletOnboarding?
    var ready = false
    var quitting = false
    var buffer = ""
    var desktopBootstrap = ""
    var recovery = RecoveryLifecycle()
    var recoveryProcess: Process?
    var recoveryMessage: String?
    let recoveryPreview = ProcessInfo.processInfo.environment["BITTREES_RECOVERY_PREVIEW"] == "1"
    var kitSetupId: UUID?
    var kitSetup: RecoverySetupSession?
    var kitSetupProcess: Process?
    var kitSetupTimeout: DispatchWorkItem?
    var kitSetupSheet: NSWindow?
    var kitRecoveryInput: Data?
    var kitRecoveryChoosing = false
    var home = URL(string: "http://127.0.0.1:43127/")!
#if STARTUP_FIXTURE
    let fixtureDirectory = ProcessInfo.processInfo.environment["BITTREES_STARTUP_FIXTURE_DIRECTORY"]
    var fixtureTerminationScheduled = false
#endif

    func applicationDidFinishLaunching(_ notification: Notification) {
#if STARTUP_FIXTURE
        guard fixtureDirectory != nil else { NSApp.terminate(nil); return }
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 480), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Bittrees AI — Isolated startup fixture"
        replaceWebView()
        startEngine()
#else
        let menu = NSMenu()
        let root = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Bittrees AI", action: #selector(showBuildInfo), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Agent setup…", action: #selector(showAgentSetup), keyEquivalent: "")
        appMenu.addItem(withTitle: "MCP connections…", action: #selector(showMCPConnections), keyEquivalent: "")
        if workflowSetupControl() != nil {
            appMenu.addItem(withTitle: "Review workflow identity…", action: #selector(reviewWorkflowIdentity), keyEquivalent: "")
        }
        if cdDeviceControl() != nil {
            appMenu.addItem(withTitle: "Review CD device registration…", action: #selector(reviewCDDeviceRegistration), keyEquivalent: "")
        }
        if centralIdentityControl() != nil {
            appMenu.addItem(withTitle: "Review central Workflows identity…", action: #selector(reviewCentralIdentity), keyEquivalent: "")
        }
        if enrollmentControl() != nil {
            if ProcessInfo.processInfo.environment["BITTREES_ENROLLMENT_PURPOSE"] == "central-workflows" {
                appMenu.addItem(withTitle: "Set up Workflows…", action: #selector(openWorkflowSetup), keyEquivalent: "")
            } else {
                appMenu.addItem(withTitle: "Connect workflows…", action: #selector(reviewEnrollment), keyEquivalent: "")
            }
        }
        if centralGatewayControl() != nil {
            appMenu.addItem(withTitle: "Prepare Workflows gateway…", action: #selector(prepareCentralGateway), keyEquivalent: "")
        }
        if centralControl() != nil {
            appMenu.addItem(withTitle: "Review task execution…", action: #selector(reviewCentralWorkflow), keyEquivalent: "")
            appMenu.addItem(withTitle: "Stop task verification", action: #selector(stopCentralWorkflow), keyEquivalent: "")
        }
        appMenu.addItem(withTitle: "Copy pairing code", action: #selector(copyPairingCode), keyEquivalent: "p")
        appMenu.addItem(NSMenuItem.separator())
        if recoveryPreview {
            appMenu.addItem(withTitle: "Set up recovery kit (preview)…", action: #selector(beginKitSetup), keyEquivalent: "")
            appMenu.addItem(withTitle: "Recover with kit (preview)…", action: #selector(chooseKitRecovery), keyEquivalent: "")
            appMenu.addItem(withTitle: "Start local companion", action: #selector(startFromRecoveryScreen), keyEquivalent: "")
        }
        appMenu.addItem(withTitle: "Restore from backup…", action: #selector(chooseBackup), keyEquivalent: "")
        appMenu.addItem(withTitle: "Restore previous copy…", action: #selector(choosePrevious), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit Bittrees AI", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        root.submenu = appMenu
        menu.addItem(root)
        let edit = NSMenuItem()
        let edits = NSMenu(title: "Edit")
        for (title, selector, key) in [("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edits.addItem(withTitle: title, action: Selector(selector), keyEquivalent: key)
        }
        edit.submenu = edits
        menu.addItem(edit)
        NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1120, height: 780), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Bittrees AI — Starting local engine"
        replaceWebView()
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if ProcessInfo.processInfo.environment["BITTREES_CENTRAL_IDENTITY_REVIEW_ONLY"] == "1" {
            window.title = "Bittrees AI — Central identity review preview"
            reviewCentralIdentity()
        } else if recoveryPreview { showRecoveryStart() } else { startEngine() }
#endif
    }
    @objc func showMCPConnections() {
        guard !quitting, !recovery.busy, window.attachedSheet == nil else { return }
        if ProcessInfo.processInfo.environment["BITTREES_MCP_WINDOW_PIPE"] == "3" {
            guard !mcpWindowBusy else { return }
            mcpWindowBusy = true
            Task {
                defer { mcpWindowBusy = false }
                var received: String?
                do {
                    received = try await Task.detached { try MCPWindowChannel.receiveSelection() }.value
                    if let received { try await insertMCPResult(received) }
                } catch {
                    let alert = NSAlert()
                    alert.messageText = "MCP connections"
                    alert.informativeText = error.localizedDescription
                    alert.addButton(withTitle:"OK")
                    if received != nil { alert.addButton(withTitle:"Copy result") }
                    if alert.runModal() == .alertSecondButtonReturn, let received {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(received, forType:.string)
                    }
                }
            }
            return
        }
        if mcpConnections?.window?.isVisible != true {
            mcpConnections = MCPConnectionsWindow { [weak self] evidence in
                guard let self else { throw MCPFailure("Local app closed.") }
                try await self.insertMCPResult(evidence)
            }
        }
        mcpConnections?.showWindow(nil)
        mcpConnections?.window?.makeKeyAndOrderFront(nil)
    }
    @MainActor func insertMCPResult(_ evidence: String) async throws {
        guard ready, let page = web.url, local(page) else { throw MCPFailure("Open and pair the local dashboard first.") }
        let inserted = try await web.callAsyncJavaScript(
            "return !window.dispatchEvent(new CustomEvent('bittrees-mcp-draft', { detail: evidence, cancelable: true }))",
            arguments:["evidence": evidence], in:nil, contentWorld:.page
        )
        guard inserted as? Bool == true else {
            throw MCPFailure("Open a paired, idle dashboard with room in its task draft (32,000 characters).")
        }
        window.makeKeyAndOrderFront(nil)
    }
    @objc func showAgentSetup() {
        guard !quitting, window != nil, window.attachedSheet == nil else { return }
        if workflowOnboarding == nil {
            workflowOnboarding = NativeWalletOnboarding(resources: Bundle.main.resourceURL, inspect: workflowSetupControl() == nil ? nil : { [weak self] in self?.reviewWorkflowIdentity() })
        }
        workflowOnboarding?.show()
    }
    @objc func showBuildInfo() {
        let alert = NSAlert()
        alert.messageText = "Bittrees AI — Development preview"
        var detail = "Build details are unavailable."
        if let url = Bundle.main.resourceURL?.appendingPathComponent("build-info.json"),
           let data = try? Data(contentsOf: url),
           let info = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let revision = info["sourceCommit"] as? String,
           revision.range(of: "^[a-f0-9]{40}$", options: .regularExpression) != nil,
           let version = info["version"] as? String,
           let dirty = info["sourceDirty"] as? Bool {
            detail = "Version \(version) · Source \(revision.prefix(12))"
            if dirty { detail += "\nIncludes local source changes." }
        }
        alert.informativeText = detail + "\n\nLocal development build. Public signing and notarization are not complete."
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window)
    }
    func replaceWebView() {
        web?.stopLoading()
        web?.navigationDelegate = nil
        web?.uiDelegate = nil
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "reviewWorkflowEnrollment", contentWorld: .page)
        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "BittreesNativeMCP/1"
        if ProcessInfo.processInfo.environment["BITTREES_ENROLLMENT_PURPOSE"] == "central-workflows",
           enrollmentControl() != nil {
            config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "reviewWorkflowEnrollment")
        }
        config.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        window.contentView = web
    }
    func startEngine() {
        guard engine?.isRunning != true, !recovery.busy, !quitting else { return }
        ready = false
        buffer = ""
        guard let resources = Bundle.main.resourceURL else { fail(); return }
        let process = Process()
        process.executableURL = resources.appendingPathComponent("node")
        process.currentDirectoryURL = resources.appendingPathComponent("engine")
        process.arguments = ["dist/apps/companion/start.js"]
        // Do not inherit NODE_OPTIONS, injected module paths, or shell credentials.
        desktopBootstrap = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "").lowercased()
        process.environment = ["HOME": NSHomeDirectory(), "TMPDIR": NSTemporaryDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8", "BITTREES_DESKTOP": "1", "BITTREES_DESKTOP_BOOTSTRAP": desktopBootstrap]
#if STARTUP_FIXTURE
        process.environment?["BITTREES_STARTUP_FIXTURE_DIRECTORY"] = fixtureDirectory
#endif
        // Forward only the fixed local MyCloud helper capability, never general shell environment.
        let inherited = ProcessInfo.processInfo.environment
        if let endpoint = inherited["BITTREES_ASSIGNMENT_HELPER_URL"], let url = URL(string: endpoint),
           url.scheme == "http", url.host == "127.0.0.1", let port = url.port, (1...65535).contains(port),
           url.path == "/crm-assignments", url.query == nil, url.fragment == nil,
           url.user == nil, url.password == nil, url.absoluteString == endpoint,
           let token = inherited["BITTREES_ASSIGNMENT_HELPER_TOKEN"],
           token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
            process.environment?["BITTREES_ASSIGNMENT_HELPER_URL"] = endpoint
            process.environment?["BITTREES_ASSIGNMENT_HELPER_TOKEN"] = token
        }
        if let endpoint = inherited["BITTREES_MYCLOUD_HELPER_URL"], let url = URL(string: endpoint),
           url.scheme == "http", url.host == "127.0.0.1", url.port != nil,
           url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
           (url.path.isEmpty || url.path == "/"),
           let secret = inherited["BITTREES_MYCLOUD_HELPER_TOKEN"],
           secret.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
            process.environment?["BITTREES_MYCLOUD_HELPER_URL"] = endpoint
            process.environment?["BITTREES_MYCLOUD_HELPER_TOKEN"] = secret
        }
        // Enrollment execution capability only. Native consent control is never forwarded.
        let enrollmentPurpose = inherited["BITTREES_ENROLLMENT_PURPOSE"] ?? "task-sync"
        if let endpoint = inherited["BITTREES_ENROLLMENT_HELPER_URL"],
           let url = URL(string: endpoint), url.scheme == "http", url.host == "127.0.0.1",
           let port = url.port, port > 0, port <= 65535,
           ((enrollmentPurpose == "task-sync" && url.path == "/enrollment") || (enrollmentPurpose == "central-workflows" && url.path == "/central-enrollment")),
           url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
           let token = inherited["BITTREES_ENROLLMENT_HELPER_TOKEN"],
           token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
            process.environment?["BITTREES_ENROLLMENT_HELPER_URL"] = endpoint
            process.environment?["BITTREES_ENROLLMENT_HELPER_TOKEN"] = token
            process.environment?["BITTREES_ENROLLMENT_PURPOSE"] = enrollmentPurpose
        }
        // Only the execution capability crosses into the core; native approval stays here.
        if let endpoint = inherited["BITTREES_TASK_SYNC_HELPER_URL"],
           let url = URL(string: endpoint), url.scheme == "http", url.host == "127.0.0.1",
           let port = url.port, port > 0, port <= 65535, url.path == "/task-sync",
           url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
           url.absoluteString == endpoint,
           let token = inherited["BITTREES_TASK_SYNC_HELPER_TOKEN"],
           token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
            process.environment?["BITTREES_TASK_SYNC_HELPER_URL"] = endpoint
            process.environment?["BITTREES_TASK_SYNC_HELPER_TOKEN"] = token
        }
        if let endpoint = inherited["BITTREES_CENTRAL_HELPER_URL"],
           let url = URL(string: endpoint), url.scheme == "http", url.host == "127.0.0.1",
           let port = url.port, port > 0, port <= 65535, url.path == "/central-workflow",
           url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
           url.absoluteString == endpoint,
           let token = inherited["BITTREES_CENTRAL_HELPER_TOKEN"],
           token.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
            process.environment?["BITTREES_CENTRAL_HELPER_URL"] = endpoint
            process.environment?["BITTREES_CENTRAL_HELPER_TOKEN"] = token
        }
        // Only the fixed cloud broker connection crosses the native boundary.
        if let endpoint = ProcessInfo.processInfo.environment["BITTREES_CLOUD_HELPER_URL"],
           let url = URL(string: endpoint), url.scheme == "http", url.host == "127.0.0.1",
           url.port != nil, url.path == "/cloud", url.user == nil, url.password == nil,
           url.query == nil, url.fragment == nil,
           let token = ProcessInfo.processInfo.environment["BITTREES_CLOUD_HELPER_TOKEN"],
           token.count == 64, token.allSatisfy({ "0123456789abcdef".contains($0) }) {
            process.environment?["BITTREES_CLOUD_HELPER_URL"] = endpoint
            process.environment?["BITTREES_CLOUD_HELPER_TOKEN"] = token
        }
        // Fixed read-only local storage activity helper; no command/path capability supplied here.
        if let endpoint = inherited["BITTREES_STORAGE_ACTIVITY_URL"],
           let url = URL(string: endpoint), url.scheme == "http", url.host == "127.0.0.1",
           url.port != nil, url.path == "/activity", url.user == nil, url.password == nil,
           url.query == nil, url.fragment == nil,
           let token = inherited["BITTREES_STORAGE_ACTIVITY_TOKEN"],
           token.count == 64, token.allSatisfy({ "0123456789abcdef".contains($0) }) {
            process.environment?["BITTREES_STORAGE_ACTIVITY_URL"] = endpoint
            process.environment?["BITTREES_STORAGE_ACTIVITY_TOKEN"] = token
        }
        lifetime = Pipe()
        process.standardInput = lifetime
        let pipe = Pipe()
        process.standardOutput = pipe
#if STARTUP_FIXTURE
        process.standardError = FileHandle.standardError
#else
        process.standardError = FileHandle.nullDevice
#endif
        output = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { handle.readabilityHandler = nil; return }
            let text = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async {
                guard let self = self, self.engine === process, !self.recovery.busy, !self.quitting else { return }
                self.buffer = String((self.buffer + text).suffix(4096))
#if STARTUP_FIXTURE
                if !self.ready,
                   let match = self.buffer.range(of: #"Bittrees AI: http://127\.0\.0\.1:[0-9]{1,5}\n"#, options: .regularExpression),
                   let url = URL(string: String(self.buffer[match]).dropFirst("Bittrees AI: ".count).trimmingCharacters(in: .whitespacesAndNewlines) + "/"),
                   let port = url.port, port != 43127, (1024...65535).contains(port) {
                    self.home = url
                }
                let announced = self.home.port != 43127
#else
                let announced = self.buffer.contains("Bittrees AI: http://127.0.0.1:43127")
#endif
                if !self.ready && announced {
                    self.ready = true
                    self.window.title = "Bittrees AI — Local companion"
                    var request = URLRequest(url: self.home.appendingPathComponent("desktop-pair"))
                    request.httpMethod = "POST"
                    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                    request.setValue("http://127.0.0.1:\(self.home.port!)", forHTTPHeaderField: "Origin")
                    request.httpBody = try? JSONSerialization.data(withJSONObject: ["code": self.desktopBootstrap])
                    self.desktopBootstrap = ""
                    self.web.load(request)
                    if let message = self.recoveryMessage {
                        self.recoveryMessage = nil
                        let alert = NSAlert()
                        alert.messageText = "Recovery finished"
                        alert.informativeText = message + "\n\nThe local workspace reconnects automatically."
                        alert.addButton(withTitle: "OK")
                        alert.beginSheetModal(for: self.window)
                    }
                }
            }
        }
        process.terminationHandler = { [weak self] ended in
            DispatchQueue.main.async {
                guard let self = self, self.engine === ended else { return }
                self.output?.fileHandleForReading.readabilityHandler = nil
                self.output = nil
                self.lifetime = nil
                self.engine = nil
                if self.recovery.busy {
                    switch self.recovery.engineStopped() {
                    case .recover: self.runRecovery()
                    case .quit: self.clearKitRecoveryInput(); NSApp.reply(toApplicationShouldTerminate: true)
                    case .ignore: break
                    }
                }
                else if self.quitting {
#if STARTUP_FIXTURE
                    exit(ended.terminationStatus == 0 ? EXIT_SUCCESS : EXIT_FAILURE)
#else
                    NSApp.reply(toApplicationShouldTerminate: true)
#endif
                }
                else if self.kitRecoveryChoosing { self.ready = false; self.window.title = "Bittrees AI — Engine stopped; recovery available" }
                else { self.fail() }
            }
        }
        engine = process
        do { try process.run() } catch { engine = nil; fail() }
    }
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(showAgentSetup) { return !quitting && window != nil && window.attachedSheet == nil }
        if menuItem.action == #selector(chooseKitRecovery) {
            return recoveryPreview && !recovery.busy && !kitRecoveryChoosing && kitSetupId == nil && !quitting && window.attachedSheet == nil && (engine == nil || ready)
        }
        if menuItem.action == #selector(startFromRecoveryScreen) {
            return recoveryPreview && engine == nil && !recovery.busy && !kitRecoveryChoosing && !quitting && window.attachedSheet == nil
        }
        if [#selector(chooseBackup), #selector(choosePrevious), #selector(copyPairingCode), #selector(beginKitSetup)].contains(menuItem.action) {
            return ready && engine?.isRunning == true && !recovery.busy && !kitRecoveryChoosing && kitSetupId == nil && !quitting && window.attachedSheet == nil
        }
        return true
    }
    @objc func chooseBackup() {
        guard ready, !recovery.busy, kitSetupId == nil, !quitting else { return }
        let panel = NSOpenPanel()
        panel.title = "Choose an encrypted Bittrees AI backup"
        panel.message = "Choose a coordinated .aib backup made by Bittrees AI. The original Keychain key is required."
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let file = panel.url else { return }
            self?.confirmRecovery(backup: file)
        }
    }
    @objc func choosePrevious() { confirmRecovery(backup: nil) }
    func confirmRecovery(backup: URL?) {
        guard ready, engine?.isRunning == true, !recovery.busy, kitSetupId == nil, !quitting else { return }
        let alert = NSAlert()
        alert.messageText = backup == nil ? "Restore the previous copy?" : "Restore this backup?"
        alert.informativeText = "The app will finish stopping its local engine, restore a fresh copy of task and memory data, then restart. Current data is kept in a separate folder. Downloaded model files and connection credentials stay in place. Remote control permissions must be approved again.\n\nKeep a current encrypted backup before continuing. You will need to pair this window again. This does not downgrade the app or recover a missing Keychain key."
        alert.addButton(withTitle: "Restore and restart")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard response == .alertFirstButtonReturn, let self = self,
                  let process = self.engine, process.isRunning, !self.quitting, self.kitSetupId == nil,
                  self.recovery.begin(backup: backup) else { return }
            self.ready = false
            self.replaceWebView() // Discard the old session and pending browser requests.
            self.window.title = "Bittrees AI — Finishing local work before recovery"
            process.terminate() // Only the engine owned by this app; never Ollama or other apps.
        }
    }
    func runRecovery() {
        if kitRecoveryInput != nil { runKitRecovery(); return }
        guard let resources = Bundle.main.resourceURL else { finishRecovery(success: false); return }
        window.title = "Bittrees AI — Restoring a separate copy"
        let process = Process()
        process.executableURL = resources.appendingPathComponent("node")
        process.currentDirectoryURL = resources.appendingPathComponent("engine")
        process.arguments = ["dist/apps/companion/activate-cli.js"] + recovery.arguments
        desktopBootstrap = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "").lowercased()
        process.environment = ["HOME": NSHomeDirectory(), "TMPDIR": NSTemporaryDirectory(), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8"]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] ended in
            DispatchQueue.main.async {
                guard let self = self, self.recoveryProcess === ended else { return }
                self.recoveryProcess = nil
                self.finishRecovery(success: ended.terminationReason == .exit && ended.terminationStatus == 0)
            }
        }
        recoveryProcess = process
        do { try process.run() } catch { recoveryProcess = nil; finishRecovery(success: false) }
    }
    func finishRecovery(success: Bool) {
        guard recovery.finished() else { NSApp.reply(toApplicationShouldTerminate: true); return }
        recoveryMessage = success
            ? "Your recovered copy is now selected. Earlier copies are retained; current source permissions still apply."
            : "Recovery could not be confirmed. Your earlier data copies are retained. Check the chosen backup, original Keychain key and available space. For a previous-copy restore, an earlier selection must exist."
        window.title = "Bittrees AI — Restarting local engine"
        startEngine()
    }
    func fail() {
#if STARTUP_FIXTURE
        FileHandle.standardError.write(Data("SWIFT_FIXTURE_STARTUP_FAILED\n".utf8))
        exit(EXIT_FAILURE)
#else
        cancelKitSetup()
        ready = false
        web?.stopLoading()
        let alert = NSAlert()
        alert.messageText = "The local companion could not run"
        alert.informativeText = "Close any other Bittrees companion, check Keychain access, and reopen this app. Your saved data has not been reset."
        if recoveryPreview && engine == nil {
            window.title = "Bittrees AI — Recovery available"
            alert.informativeText = "The local engine stopped. Your data has not been reset. Use Recover with kit in the app menu if the storage key is missing, or check Keychain access and try Start local companion."
            alert.addButton(withTitle: "OK")
            alert.beginSheetModal(for: window)
        } else { alert.runModal(); NSApp.terminate(nil) }
#endif
    }
    @objc func copyPairingCode() {
        guard ready, engine?.isRunning == true else { return }
        let file = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support/Bittrees AI/pairing-code.txt")
        let alert = NSAlert()
        if let code = try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
           code.range(of: "^[a-f0-9]{24}$", options: .regularExpression) != nil {
            NSPasteboard.general.clearContents()
            if NSPasteboard.general.setString(code, forType: .string) {
                alert.messageText = "Pairing code copied"
                alert.informativeText = "Paste it into Connect to this Mac in your browser and choose Open workspace. If the code has expired or was already used, quit and reopen Bittrees AI, then copy the new code."
            } else {
                alert.messageText = "Pairing code could not be copied"
                alert.informativeText = "Try Copy pairing code again."
            }
        } else {
            alert.messageText = "Pairing code unavailable"
            alert.informativeText = "Quit and reopen Bittrees AI, then choose Copy pairing code again."
        }
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window)
    }
    func local(_ url: URL) -> Bool {
        url.scheme == "http" && url.host == "127.0.0.1" && url.port == home.port && url.user == nil && url.password == nil
    }
#if STARTUP_FIXTURE
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard ready, webView.url == home else { return }
        webView.evaluateJavaScript("document.title") { title, error in
            guard error == nil, title as? String == "Bittrees AI" else { return }
            FileHandle.standardOutput.write(Data("SWIFT_FIXTURE_PAIRED port=\(self.home.port!)\n".utf8))
            guard !self.fixtureTerminationScheduled else { return }
            self.fixtureTerminationScheduled = true
            let hold = Int(ProcessInfo.processInfo.environment["BITTREES_STARTUP_FIXTURE_HOLD_SECONDS"] ?? "0") ?? 0
            guard (0...120).contains(hold) else { exit(EXIT_FAILURE) }
            DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(hold)) {
                // Do not enter AppKit's terminateLater nested event loop from a
                // main-queue callback: the owned-process completion also needs
                // this queue. Only the disposable fixture uses this exit path.
                self.quitting = true
                if let process = self.engine, process.isRunning { process.terminate() }
                else { exit(EXIT_SUCCESS) }
            }
        }
    }
#endif
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.name == "reviewWorkflowEnrollment", message.body is NSNull,
              message.webView === web, message.frameInfo.isMainFrame,
              let origin = message.frameInfo.request.url, local(origin),
              ready, !quitting, !recovery.busy, !kitRecoveryChoosing,
              kitSetupId == nil, window.attachedSheet == nil else {
            replyHandler(nil, "Open the workflow setup page in Bittrees AI.")
            return
        }
        presentEnrollmentReview { approved, error in replyHandler(approved, error) }
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.absoluteString == "bittrees-ai://mcp-connections" {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
               let origin = action.sourceFrame.request.url, local(origin) { showMCPConnections() }
            return
        }
        if url.absoluteString == "bittrees-ai://review-central-identity" {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
               let origin = action.sourceFrame.request.url, local(origin) { reviewCentralIdentity() }
            return
        }
        if local(url) || (action.shouldPerformDownload && url.absoluteString.hasPrefix("blob:http://127.0.0.1:43127/")) {
            decisionHandler(action.shouldPerformDownload ? .download : .allow)
        } else {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated && url.scheme == "https" { NSWorkspace.shared.open(url) }
        }
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "https" { NSWorkspace.shared.open(url) }
        return nil
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard kitSetupId == nil, !kitRecoveryChoosing, !recovery.busy, let url = frame.request.url, local(url) else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = "Bittrees AI"
        alert.informativeText = message
        alert.addButton(withTitle: "Continue")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { response in completionHandler(response == .alertFirstButtonReturn) }
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard kitSetupId == nil, !kitRecoveryChoosing, !recovery.busy else { completionHandler(nil); return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.url : nil) }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        workflowOnboarding?.window.close()
        if kitSetupId != nil { quitting = true; cancelKitSetup() }
        if recovery.requestQuit() {
            quitting = true
            window.title = "Bittrees AI — Finishing recovery before quitting"
            return .terminateLater
        }
        guard let process = engine, process.isRunning else { return .terminateNow }
        quitting = true
        window.title = "Bittrees AI — Finishing local shutdown"
        process.terminate()
        return .terminateLater
    }
}
@main
struct CompanionMain {
    static func main() {
        // This must precede NSApplication, the delegate, recovery and all helpers.
        // A preflight is a separate, terminating invocation, never a paused worker.
        let arguments = CommandLine.arguments.dropFirst()
        if arguments.contains(where: {
            let option = $0.lowercased()
            return option.hasPrefix("--pilot") || (option.hasPrefix("-") && option.contains("preflight"))
        }) {
            guard arguments.elementsEqual(["--pilot-preflight"]) else {
                print("Invalid pilot inspection arguments. No worker started.")
                exit(64)
            }
            inspectPilot()
            return
        }
        startNormally()
    }

    private static func inspectPilot() {
        // Only public package metadata. Do not query the profile, keychain or a service.
        var source = "unavailable"
        if let root = Bundle.main.resourceURL,
           Bundle.main.bundleURL.pathExtension == "app" {
            let file = root.appendingPathComponent("build-info.json")
            if let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
               values.isRegularFile == true, values.isSymbolicLink == false,
               let size = values.fileSize, size <= 16384,
               let bytes = try? Data(contentsOf: file),
               let info = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
               let commit = info["sourceCommit"] as? String, commit.utf8.count == 40,
               commit.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) {
                source = commit
            }
        }
        print("""
        Bittrees AI — inspection only
        Package source (unverified) · \(source)
        HOLD · No worker started. Existing processes are outside this inspection.
        No vault, queue, enrollment or permission was inspected.
        Owner review required before a separate launch
        • One agent and device, current Roles authority and runtime limits
        • One exact task and workflow revision, expected CRM note and readback
        • No status change or successor. Confirm unrelated jobs cannot start.
        This check neither approves nor starts the pilot.
        """)
    }

    private static func startNormally() {
        let app = NSApplication.shared
        let delegate = Companion()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}
