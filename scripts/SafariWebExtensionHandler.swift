import OSLog
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
	private enum ResultCode: String {
		case success = "ok"
		case unavailable
		case noPermission = "no-permission"
		case noTab = "no-tab"
		case missingSession = "missing-403"
		case forbidden = "denied-403"
		case unauthorized = "denied-401"
		case httpError = "http-error"
		case invalidAccount = "invalid-account"
	}

	func beginRequest(with context: NSExtensionContext) {
		let input = context.inputItems.first as? NSExtensionItem
		let report = input?.userInfo?[SFExtensionMessageKey] as? [String: String]
		let logged = logReport(report)
		let reply = NSExtensionItem()
		reply.userInfo = [SFExtensionMessageKey: ["logged": logged]]
		context.completeRequest(returningItems: [reply])
	}

	private func logReport(_ report: [String: String]?) -> Bool {
		guard let report, report.count == 2,
		      let background = ResultCode(rawValue: report["background"] ?? ""),
		      let tab = ResultCode(rawValue: report["tab"] ?? "")
		else {
			return false
		}
		let logger = Logger(subsystem: "dev.mediatheka.local.Mediatheka", category: "SignIn")
		logger.notice("Background \(background.rawValue, privacy: .public) tab \(tab.rawValue, privacy: .public)")
		return true
	}
}
