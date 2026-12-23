// Asks for one permission after another, so the prompts always come in the same order.
import AppKit
import AVFoundation
import Contacts
import EventKit
import Photos

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(
  contentRect: NSRect(x: 40, y: 40, width: 300, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Prompt Sample"
window.makeKeyAndOrderFront(nil)

Task {
  _ = try? await CNContactStore().requestAccess(for: .contacts)
  _ = await AVCaptureDevice.requestAccess(for: .audio)
  _ = await AVCaptureDevice.requestAccess(for: .video)
  _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
  _ = try? await EKEventStore().requestFullAccessToEvents()
  _ = try? await EKEventStore().requestFullAccessToReminders()
  await Task.detached {
    var error: NSDictionary?
    NSAppleScript(source: "tell application \"Finder\" to get name of home")?.executeAndReturnError(&error)
  }.value
  // macOS answers these at once and leaves its window open.
  _ = CGRequestScreenCaptureAccess()
  try? await Task.sleep(nanoseconds: 15_000_000_000)
  _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
}
app.run()
