// Stands in for `@vscode/extension-telemetry`. Nothing about anybody's work leaves the page.

export default class TelemetryReporter {
  sendTelemetryEvent(): void {}
  sendTelemetryErrorEvent(): void {}
  sendRawTelemetryEvent(): void {}
  async dispose(): Promise<void> {}
}
