import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

struct ScreenshotPayload: Codable {
    let width: Int
    let height: Int
    let pngBase64: String
}

enum ScreenCaptureHelper {
    static func captureMainDisplayBase64() async throws -> ScreenshotPayload {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let mainDisplayID = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == mainDisplayID })
            ?? content.displays.first
        else {
            throw NSError(
                domain: "t3nokvm.screencapture",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "No active display found via ScreenCaptureKit. Start a virtual display or attach a monitor."]
            )
        }

        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = display.width
        config.height = display.height
        config.capturesAudio = false
        config.showsCursor = true

        let cgImage = try await SCScreenshotManager.captureImage(
            contentFilter: filter,
            configuration: config
        )

        let rep = NSBitmapImageRep(cgImage: cgImage)
        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            throw NSError(
                domain: "t3nokvm.screencapture",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Failed to encode ScreenCaptureKit frame as PNG."]
            )
        }

        return ScreenshotPayload(
            width: cgImage.width,
            height: cgImage.height,
            pngBase64: pngData.base64EncodedString()
        )
    }
}
