import Darwin
import Foundation
import Security

struct KeychainStatusPayload: Codable {
    let path: String
    let unlocked: Bool
    let readable: Bool
    let writable: Bool
    let statusCode: Int32
    let statusFlags: UInt32
}

struct KeychainUnlockPayload: Codable {
    let path: String
    let unlocked: Bool
    let statusCode: Int32
    let message: String
}

enum KeychainService {
    private static let maxStdinBytes = 4096

    private static func expandPath(_ raw: String) -> String {
        return (raw as NSString).expandingTildeInPath
    }

    static func status(path rawPath: String) -> KeychainStatusPayload {
        let path = expandPath(rawPath)
        var kc: SecKeychain?
        let openStatus = SecKeychainOpen(path, &kc)
        guard openStatus == errSecSuccess, let keychain = kc else {
            return KeychainStatusPayload(
                path: path,
                unlocked: false,
                readable: false,
                writable: false,
                statusCode: openStatus,
                statusFlags: 0
            )
        }

        var flags: SecKeychainStatus = 0
        let getStatus = SecKeychainGetStatus(keychain, &flags)
        let unlocked = (flags & kSecUnlockStateStatus) != 0
        let readable = (flags & kSecReadPermStatus) != 0
        let writable = (flags & kSecWritePermStatus) != 0

        return KeychainStatusPayload(
            path: path,
            unlocked: getStatus == errSecSuccess && unlocked,
            readable: readable,
            writable: writable,
            statusCode: getStatus,
            statusFlags: flags
        )
    }

    /// Unlocks a file-based macOS Keychain reading the password strictly from stdin in memory
    /// so the secret never appears in `ps` / process argv.
    static func unlockFromStdin(path rawPath: String) -> KeychainUnlockPayload {
        let path = expandPath(rawPath)

        guard var bytes = readBoundedStdinBytes() else {
            return KeychainUnlockPayload(
                path: path,
                unlocked: false,
                statusCode: errSecParam,
                message: "Keychain password input exceeds \(maxStdinBytes) bytes limit"
            )
        }
        defer {
            bytes.withUnsafeMutableBufferPointer { buffer in
                if let base = buffer.baseAddress {
                    _ = memset(base, 0, buffer.count)
                }
            }
            for index in bytes.indices {
                bytes[index] = 0
            }
        }

        // Strip exactly one protocol line terminator (\n or \r\n), preserving any
        // bytes that are part of the password itself.
        if bytes.last == 0x0A {
            bytes.removeLast()
            if bytes.last == 0x0D {
                bytes.removeLast()
            }
        }

        var kc: SecKeychain?
        let openStatus = SecKeychainOpen(path, &kc)
        guard openStatus == errSecSuccess, let keychain = kc else {
            return KeychainUnlockPayload(
                path: path,
                unlocked: false,
                statusCode: openStatus,
                message: "SecKeychainOpen failed with OSStatus \(openStatus)"
            )
        }

        let unlockStatus: OSStatus = bytes.withUnsafeBufferPointer { buffer in
            let length = UInt32(buffer.count)
            let passwordPtr = buffer.baseAddress.map { UnsafeRawPointer($0) }
            return SecKeychainUnlock(keychain, length, passwordPtr, true)
        }

        if unlockStatus == errSecSuccess {
            return KeychainUnlockPayload(
                path: path,
                unlocked: true,
                statusCode: 0,
                message: "Keychain unlocked cleanly via SecKeychainUnlock (stdin, zero argv exposure)."
            )
        }

        return KeychainUnlockPayload(
            path: path,
            unlocked: false,
            statusCode: unlockStatus,
            message: "SecKeychainUnlock failed with OSStatus \(unlockStatus)"
        )
    }

    private static func readBoundedStdinBytes() -> [UInt8]? {
        var bytes: [UInt8] = []
        let handle = FileHandle.standardInput
        while bytes.count <= maxStdinBytes {
            let remaining = maxStdinBytes + 1 - bytes.count
            let chunk = handle.readData(ofLength: remaining)
            if chunk.isEmpty { break }
            bytes.append(contentsOf: chunk)
        }
        guard bytes.count <= maxStdinBytes else {
            for index in bytes.indices { bytes[index] = 0 }
            return nil
        }
        return bytes
    }
}
