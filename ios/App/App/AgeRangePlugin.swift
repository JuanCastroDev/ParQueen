import Capacitor
import DeclaredAgeRange

/// Asks Apple for this person's age range with one age gate, 18, where a law requires the question. Apple shows
/// its own sheet when one is needed. What the answer means is decided in utils/ageRange.ts; nothing is kept or
/// logged here.
@objc(AgeRangePlugin)
public class AgeRangePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AgeRangePlugin"
    public let jsName = "AgeRange"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise),
    ]

    /// Rejects without a reason when there is no answer: older iOS, no Apple Account, no network.
    @objc func request(_ call: CAPPluginCall) {
        // iOS 26.0 and 26.1 could answer, but cannot tell whether a law requires the question.
        guard #available(iOS 26.2, *) else {
            call.reject("Age range is not available.")
            return
        }
        Task { @MainActor in
            guard let viewController = self.bridge?.viewController else {
                call.reject("Age range is not available.")
                return
            }
            do {
                // California Civil Code 1798.501(e): no request where no law requires one. Apple decides by the
                // person's region and account.
                guard try await AgeRangeService.shared.isEligibleForAgeFeatures else {
                    call.resolve(["notRequired": true])
                    return
                }
                let response = try await AgeRangeService.shared.requestAgeRange(ageGates: 18, in: viewController)
                switch response {
                case .sharing(let range):
                    var answer: [String: Any] = [:]
                    if let lowerBound = range.lowerBound { answer["lowerBound"] = lowerBound }
                    if let upperBound = range.upperBound { answer["upperBound"] = upperBound }
                    call.resolve(answer)
                case .declinedSharing:
                    call.resolve(["declined": true])
                @unknown default:
                    call.reject("Age range is not available.")
                }
            } catch {
                call.reject("Age range is not available.")
            }
        }
    }
}
