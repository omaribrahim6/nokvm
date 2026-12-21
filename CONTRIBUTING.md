# Contributing to `t3nokvm`

Contributions are welcome, especially empirical macOS verification reports across different macOS versions (Sonoma 14, Sequoia 15, Tahoe 26, Golden Gate 27) and Apple Silicon / Intel hardware.

## Development Setup

```bash
npm ci
npm run typecheck   # src and test/ (tsconfig.test.json)
npm test
npm run build
npm link            # optional: puts `t3nokvm` on your PATH; otherwise use `node dist/cli.js`
```

## Building the Native macOS Swift Helper

On macOS 14+ with Xcode Command Line Tools:

```bash
cd native/macos-helper
swift build -c release
```

## Contributing Empirical Prompt Verification Results

Run the built-in verification suite on your Mac and attach the generated `report.md` and `report.json` (redacting hostnames if desired):

```bash
t3nokvm doctor --target mac
t3nokvm verify --target mac --out ./verify-reports/my-mac
```

Please include:
- Exact macOS version (`sw_vers`) and chip (`uname -m`)
- Which backends were active (`rfb`, `driverkit`, `cgevent`)
- Whether any prompt behaved differently from `docs/PROMPT_MATRIX.md`
