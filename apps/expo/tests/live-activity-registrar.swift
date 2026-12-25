
// Appended to the installed registrar by live-activity-registrar.sh so the test
// can drive its private coordinator without exposing any new app API.
struct LiveActivityAttributes {
  let tokenRegistrationURL: String? = "https://example.invalid/register"
  var tokenRegistrationToken: String? = "synthetic"
  let deliveryId: String? = "delivery"
}

final class Activity<Attributes> {
  static var activities: [Activity<LiveActivityAttributes>] { [Fixture.activity] }
  static var activityUpdates: AsyncStream<Activity<LiveActivityAttributes>> { AsyncStream { $0.finish() } }
  let id = "native"
  var attributes = LiveActivityAttributes()
  var pushToken: Data? = Data([0xab])
  var pushTokenUpdates: AsyncStream<Data> { AsyncStream { $0.finish() } }
}

enum Fixture {
  static let activity = Activity<LiveActivityAttributes>()
}

enum MockClock {
  static var delays: [UInt64] = []
  static func sleep(nanoseconds: UInt64) async throws { delays.append(nanoseconds) }
}

actor URLSession {
  static let shared = URLSession()
  var tokens: [String] = []

  func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    precondition(request.url?.absoluteString == "https://example.invalid/register")
    precondition(request.httpMethod == "POST")
    precondition(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
    let payload = try JSONDecoder().decode([String: String].self, from: request.httpBody!)
    let token = payload["updateToken"]!
    precondition(payload == [
      "nativeActivityId": "native", "registrationToken": "synthetic",
      "deliveryId": "delivery", "updateToken": token,
    ])
    tokens.append(token)
    let status = await HarkLiveActivityTokenCoordinator.shared.respond(to: tokens.count)
    return (Data(), HTTPURLResponse(url: request.url!, statusCode: status,
                                    httpVersion: nil, headerFields: nil)!)
  }
}

extension HarkLiveActivityTokenCoordinator {
  func respond(to attempt: Int) -> Int {
    // Re-enter the actor before the HTTP response is acknowledged.
    switch attempt {
    case 1...6:
      retryOnForeground()
      return 503
    case 7:
      return 204
    case 8:
      let activity = Fixture.activity
      activity.pushToken = Data([0xcd])
      retryOnForeground()
      activity.pushToken = Data([0xde])
      register(activity.pushToken!, for: activity)
      return 200
    case 9, 11:
      return 200
    case 10:
      Fixture.activity.pushToken = Data([0xfa])
      retryOnForeground()
      return 503
    default:
      fatalError("unexpected upload")
    }
  }

  func check(_ expected: [String]) async {
    let deadline = ContinuousClock.now + .seconds(5)
    while !pending.isEmpty {
      precondition(ContinuousClock.now < deadline, "registrar did not drain")
      await Task.yield()
    }
    let actual = await URLSession.shared.tokens
    precondition(actual == expected)
  }

  func runTests() async {
    let activity = Fixture.activity
    start()
    await tokenObservers[activity.id]?.value
    await check(Array(repeating: "ab", count: 5))
    precondition(MockClock.delays == [500_000_000, 1_000_000_000, 2_000_000_000, 4_000_000_000])

    retryOnForeground()
    await check(Array(repeating: "ab", count: 6))
    retryOnForeground()
    let recovered = Array(repeating: "ab", count: 7)
    await check(recovered)
    retryOnForeground()
    await check(recovered)

    activity.pushToken = Data([0xbc])
    retryOnForeground()
    await check(recovered + ["bc", "de"])
    retryOnForeground()
    await check(recovered + ["bc", "de"])

    // A failed response for a superseded token must not schedule stale retries.
    activity.pushToken = Data([0xef])
    register(activity.pushToken!, for: activity)
    let rotated = recovered + ["bc", "de", "ef", "fa"]
    await check(rotated)
    precondition(MockClock.delays.count == 4)

    activity.pushToken = nil
    retryOnForeground()
    await check(rotated)
    activity.pushToken = Data([0xef])
    activity.attributes.tokenRegistrationToken = nil
    retryOnForeground()
    await check(rotated)
    print("Swift registrar checks passed")
  }
}

await HarkLiveActivityTokenCoordinator.shared.runTests()
