import Synchronization

/// `work`'s answer, or `fallback` once `limit` has passed, when `work` is
/// cancelled. Unlike a task group this never waits for `work` to wind down: a
/// system call whose reply never comes (see `CodeVault`) is left behind, not
/// waited on.
nonisolated func withDeadline<T: Sendable>(
    _ limit: Duration, or fallback: T, _ work: @escaping @Sendable () async -> T
) async -> T {
    await withCheckedContinuation { (done: CheckedContinuation<T, Never>) in
        let answer = Answer(done)
        let task = Task { answer.give(await work()) }
        Task {
            try? await Task.sleep(for: limit)
            task.cancel()
            answer.give(fallback)
        }
    }
}

nonisolated private final class Answer<T: Sendable>: Sendable {
    private let pending: Mutex<CheckedContinuation<T, Never>?>

    init(_ continuation: CheckedContinuation<T, Never>) {
        pending = Mutex(continuation)
    }

    func give(_ value: T) {
        pending.withLock { $0.take() }?.resume(returning: value)
    }
}
