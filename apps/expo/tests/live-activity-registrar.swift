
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
  var updates = AsyncStream<Data>.makeStream()
  var pushTokenUpdates: AsyncStream<Data> { updates.stream }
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
  private var inFlight = false

  func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    precondition(!inFlight, "overlapping registration requests")
    inFlight = true
    defer { inFlight = false }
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
  func respond(to attempt: Int) async -> Int {
    // Re-enter the actor before the HTTP response is acknowledged.
    switch attempt {
    case 1...6:
      retryOnForeground()
      return 503
    case 7:
      return 204
    case 8:
      // Hold A's response. The stream rotates twice while the snapshot stays
      // at A. Only the latest emission B should survive in the queue.
      let activity = Fixture.activity
      let emitted = Data([0xde])
      activity.updates.continuation.yield(Data([0xcd]))
      activity.updates.continuation.yield(emitted)
      activity.updates.continuation.finish()
      await tokenObservers[activity.id]?.value
      precondition(pending[activity.id]?.token == emitted, "observer dropped emitted token")
      retryOnForeground()
      precondition(pending[activity.id]?.token == emitted, "snapshot displaced queued token")
      return 200
    case 9...14:
      // Even a snapshot that advances to the superseded intermediate emission
      // is still behind B. Scan with each response held open.
      if attempt == 11 { Fixture.activity.pushToken = Data([0xcd]) }
      retryOnForeground()
      precondition(pending[Fixture.activity.id]?.token == Data([0xde]))
      return 503
    case 15, 16, 18, 24:
      return 200
    case 17:
      Fixture.activity.pushToken = Data([0xfa])
      retryOnForeground()
      return 503
    case 19:
      // The previously registered snapshot can reappear while FB is in flight.
      Fixture.activity.pushToken = Data([0xef])
      retryOnForeground()
      precondition(pending[Fixture.activity.id]?.token == Data([0xfb]), "old snapshot displaced emitted token")
      Fixture.activity.pushToken = nil
      return 503
    case 20...23:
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
    let deadline = ContinuousClock.now + .seconds(5)
    while await URLSession.shared.tokens.isEmpty {
      precondition(ContinuousClock.now < deadline, "initial snapshot was not registered")
      await Task.yield()
    }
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
    let exhausted = recovered + ["bc"] + Array(repeating: "de", count: 5)
    await check(exhausted)
    precondition(MockClock.delays.count == 8)
    retryOnForeground()
    await check(exhausted + ["de"])
    retryOnForeground()
    let acknowledged = exhausted + ["de", "de"]
    await check(acknowledged)
    // A stale scan after B's acknowledgment must not upload an older token.
    activity.pushToken = Data([0xbc])
    retryOnForeground()
    await check(acknowledged)

    // A fresh snapshot can rotate again even if we never saw B in a scan.
    activity.pushToken = Data([0xea])
    retryOnForeground()
    await check(acknowledged + ["ea"])

    // A failed response for a superseded token must not schedule stale retries.
    activity.pushToken = Data([0xef])
    register(activity.pushToken!, for: activity)
    let rotated = acknowledged + ["ea", "ef", "fa"]
    await check(rotated)
    precondition(MockClock.delays.count == 8)

    activity.pushToken = nil
    retryOnForeground()
    await check(rotated)
    activity.pushToken = Data([0xef])
    activity.attributes.tokenRegistrationToken = nil
    retryOnForeground()
    await check(rotated)
    // Reattach the synthetic observer and emit a token while pushToken is nil.
    activity.attributes.tokenRegistrationToken = "synthetic"
    activity.pushToken = nil
    activity.updates = AsyncStream<Data>.makeStream()
    tokenObservers[activity.id] = nil
    observe(activity)
    activity.updates.continuation.yield(Data([0xfb]))
    activity.updates.continuation.finish()
    await tokenObservers[activity.id]?.value
    let missingSnapshot = rotated + Array(repeating: "fb", count: 5)
    await check(missingSnapshot)
    retryOnForeground()
    await check(missingSnapshot + ["fb"])
    activity.pushToken = Data([0xfa])
    retryOnForeground()
    await check(missingSnapshot + ["fb"])
    print("Swift registrar checks passed")
  }
}

await HarkLiveActivityTokenCoordinator.shared.runTests()
