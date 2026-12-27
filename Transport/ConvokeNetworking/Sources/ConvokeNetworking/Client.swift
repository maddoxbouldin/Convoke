import Foundation
import Network

public enum ConnectionState: Sendable, Equatable {
  case disconnected, connecting, needsLANConfirmation, online, offline, stale, expired
  case rateLimited(until: Date)
  case relayUnavailable, storageFailure
}

public actor DesktopClient {
  let transport: any HTTPTransport
  let vault: any CredentialStore
  let cache: SnapshotFile
  let now: @Sendable () -> Date
  let pause: @Sendable (Duration) async throws -> Void
  var trust: Trust?
  var invitation: Invitation?
  var active: UUID?
  var cancelRequest: (@Sendable () -> Void)?
  var screenRequest: (id: UUID, cancel: @Sendable () -> Void)?
  var previewRequests: [UUID: Task<HTTPReply, Error>] = [:]
  var workspaceRequests: [UUID: Task<HTTPReply, Error>] = [:]
  var activitySequence = 0
  var limitedUntil: Date?
  var reachable = true
  var confirmedLAN = false
  var catalog: (chatID: String?, value: DesktopCatalog)?
  var generation = UUID()
  private var observerID: UUID?
  public internal(set) var state: ConnectionState = .disconnected
  public internal(set) var snapshot: Snapshot?
  public internal(set) var cacheWriteFailed = false

  /// Safe for a confirmation sheet. Never expose the full invitation.
  public var pairedOrigin: URL? { trust == nil ? nil : invitation?.origin }
  public var pairedMode: Mode? { trust == nil ? nil : invitation?.mode }

  public var isStale: Bool {
    guard state == .online, let snapshot else { return true }
    return !(0...15).contains(now().timeIntervalSince(snapshot.fetchedAt))
  }

  public init(
    transport: any HTTPTransport = DesktopTransport(),
    credentials: any CredentialStore = KeychainStore(),
    cacheURL: URL? = URL.cachesDirectory.appending(path: "ConvokeNetworking/active.sealed"),
    now: @escaping @Sendable () -> Date = { Date() },
    pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  ) {
    self.transport = transport
    self.vault = credentials
    self.cache = SnapshotFile(url: cacheURL)
    self.now = now
    self.pause = pause
  }

  func persist(_ record: Trust) throws {
    do { try vault.save(JSONEncoder().encode(record)) } catch {
      state = .storageFailure
      throw ConnectionError.storage
    }
    trust = record
  }

  /// Restoring trust never sends a request. Explicitly confirm the current LAN first.
  public func restore() throws {
    guard active == nil, trust == nil else { throw ConnectionError.busy }
    do {
      guard let bytes = try vault.read() else { return }
      let record = try JSONDecoder().decode(Trust.self, from: bytes)
      let invite = try Invitation(record.link)
      guard record.cacheKey.count == 32 else { throw ConnectionError.storage }
      invitation = invite
      trust = record
      snapshot = cache.read(key: record.cacheKey)
      state = invite.mode == .lan ? .needsLANConfirmation : .stale
    } catch {
      state = .storageFailure
      throw ConnectionError.storage
    }
  }

  @discardableResult
  public func pair(_ invite: Invitation, trustedLAN: Bool = false) async throws -> Directory {
    guard trust == nil, active == nil else { throw ConnectionError.busy }
    guard invite.mode != .lan || trustedLAN else { throw ConnectionError.untrustedNetwork }
    let existing: Data?
    do { existing = try vault.read() } catch {
      state = .storageFailure
      throw ConnectionError.storage
    }
    guard existing == nil else { throw ConnectionError.busy }
    confirmedLAN = trustedLAN
    invitation = invite
    state = .connecting
    let token = UUID()
    active = token
    defer {
      if active == token {
        active = nil
        if trust == nil { invitation = nil }
      }
    }
    do {
      let directory = try await list(token)
      guard active == token else { throw CancellationError() }
      try Task.checkCancellation()
      try persist(Trust(invite))
      state = .online
      update(Snapshot(directory: directory, chat: nil, fetchedAt: now()))
      return directory
    } catch {
      if active == token && state == .connecting { state = .disconnected }
      throw error
    }
  }

  /// Use only a fresh invitation scanned directly from Desktop after tunnel recovery.
  /// Validate the new origin with its own QR credential and retain the original write journal.
  public func renewRelay(_ scanned: Invitation) async throws {
    guard var record = trust, let original = invitation, original.mode == .internet,
      scanned.mode == .internet, scanned.bearer == original.bearer
    else {
      throw ConnectionError.invalidInvitation
    }
    let token = try begin()
    state = .connecting
    defer {
      if active == token {
        active = nil
        if state == .connecting { state = .relayUnavailable }
      }
    }
    let probe = DesktopClient(
      transport: transport, credentials: ProbeVault(), cacheURL: nil, now: now, pause: pause)
    let job = Task { try await probe.pair(scanned) }
    cancelRequest = { job.cancel() }
    defer { if active == token { cancelRequest = nil } }
    let directory: Directory
    do {
      directory = try await withTaskCancellationHandler(
        operation: { try await job.value },
        onCancel: { job.cancel() })
    } catch ConnectionError.rateLimited(let until) {
      guard active == token else { throw CancellationError() }
      limitedUntil = until
      state = .rateLimited(until: until)
      throw ConnectionError.rateLimited(until)
    }
    try Task.checkCancellation()
    guard active == token else { throw CancellationError() }
    record.link = scanned.raw
    try persist(record)
    screenRequest?.cancel()
    screenRequest = nil
    cancelPreviews()
    cancelWorkspaceRequests()
    invitation = scanned
    update(Snapshot(directory: directory, chat: nil, fetchedAt: now()))
    state = .online
  }

  private func cancelWorkspaceRequests() {
    for request in workspaceRequests.values { request.cancel() }
    workspaceRequests.removeAll()
  }

  private func interrupt() {
    cancelWorkspaceRequests()
    cancelPreviews()
    catalog = nil
    active = nil
    cancelRequest?()
    cancelRequest = nil
    screenRequest?.cancel()
    screenRequest = nil
  }

  public func disconnect() throws {
    generation = UUID()
    observerID = nil
    interrupt()
    invitation = nil
    trust = nil
    confirmedLAN = false
    limitedUntil = nil
    snapshot = nil
    cache.clear()
    cacheWriteFailed = false
    state = .disconnected
    do { try vault.clear() } catch {
      state = .storageFailure
      throw ConnectionError.storage
    }
  }

  public func networkChanged(available: Bool) {
    reachable = available
    interrupt()
    guard trust != nil else {
      if state == .connecting {
        invitation = nil
        state = .disconnected
      }
      return
    }
    if invitation?.mode == .lan { confirmedLAN = false }
    state = !available ? .offline : (invitation?.mode == .lan ? .needsLANConfirmation : .stale)
  }

  public func confirmTrustedLAN() {
    guard trust != nil, invitation?.mode == .lan, reachable else { return }
    confirmedLAN = true
    state = .stale
  }

  /// Run alongside foreground polling. Cancellation tears down the monitor.
  public func observeNetwork() async {
    let stream = AsyncStream<Bool> { continuation in
      let monitor = NWPathMonitor()
      monitor.pathUpdateHandler = { path in continuation.yield(path.status == .satisfied) }
      continuation.onTermination = { _ in monitor.cancel() }
      monitor.start(queue: DispatchQueue(label: "ConvokeNetworking.path"))
    }
    await observeNetwork(stream)
  }

  // A monitor belongs to one foreground lifetime. Never allow an old task to
  // revive a backgrounded client or revoke a replacement session's trust.
  func observeNetwork(_ stream: AsyncStream<Bool>) async {
    let id = UUID()
    observerID = id
    defer {
      if observerID == id {
        observerID = nil
        if invitation?.mode == .lan { networkChanged(available: false) }
      }
    }
    var initial = true
    for await available in stream {
      guard !Task.isCancelled, observerID == id else { return }
      if !initial || available != reachable { networkChanged(available: available) }
      initial = false
    }
  }

  func begin() throws -> UUID {
    try Task.checkCancellation()
    guard trust != nil else { throw ConnectionError.disconnected }
    guard active == nil else { throw ConnectionError.busy }
    try checkAccess()
    let token = UUID()
    active = token
    return token
  }

  func checkAccess() throws {
    guard reachable else { throw ConnectionError.offline }
    guard invitation?.mode != .lan || confirmedLAN else { throw ConnectionError.untrustedNetwork }
    if let date = limitedUntil, date > now() {
      state = .rateLimited(until: date)
      throw ConnectionError.rateLimited(date)
    }
  }

  func update(_ value: Snapshot) {
    catalog = nil
    snapshot = value
    guard let trust else { return }
    do {
      try cache.save(value, key: trust.cacheKey)
      cacheWriteFailed = false
    } catch {
      cache.clear()
      cacheWriteFailed = true
    }
  }

  func list(_ token: UUID) async throws -> Directory {
    let directory: Directory = try await json(token, path: "")
    guard directory.mode == invitation?.mode, directory.chats.allSatisfy({ identifier($0.id) }),
      Set(directory.chats.map(\.id)).count == directory.chats.count
    else {
      throw ConnectionError.invalidResponse
    }
    return directory
  }
}
