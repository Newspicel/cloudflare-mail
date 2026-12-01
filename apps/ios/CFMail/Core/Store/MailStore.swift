import Foundation
import OSLog
import SwiftUI

/// What the thread list is showing. A mailbox scope pairs with a `MailView`
/// (inbox/sent/…); a folder scope is user-level filing and has no views.
enum MailScope: Hashable, Codable {
    case mailbox(String)
    case folder(String)

    var mailboxId: String? { if case .mailbox(let id) = self { id } else { nil } }
    var folderId: String? { if case .folder(let id) = self { id } else { nil } }
    var isAllMail: Bool { mailboxId == APIClient.allMailboxes }
}

enum ConnectionState: Equatable {
    case offline
    case connecting
    case live
}

/// What a thread list is of. Any change to it makes a different list.
struct ListQuery: Hashable {
    var scope: MailScope
    var view: MailView
    var unreadOnly: Bool
}

/// One list as loaded, replaced whole when its query changes: an old list's
/// rows, cursor, tab, selection and loading flags go with it, and a load can
/// only land on the list it was started for (`id`).
struct ThreadList {
    let query: ListQuery
    let id: Int
    var category: MailCategory = .all
    var threads: [MailThread] = []
    var drafts: [Draft] = []
    var nextCursor: String?
    var selection: Set<String> = []
    /// The load that owns each spinner; a superseded one leaves it alone.
    var headLoad: Int?
    var moreLoad: Int?
    var error: String?
}

/// Everything the mail UI reads from. One store per signed-in session; it owns
/// the catalogue (mailboxes, folders, labels), the current list, and the SSE
/// subscription that keeps them honest.
@Observable
final class MailStore {
    private static let log = Logger(subsystem: "dev.newspicel.cfmail", category: "store")

    let client: APIClient
    private unowned let app: AppModel

    // Catalogue
    private(set) var mailboxes: [MailboxSummary] = []
    private(set) var folders: [Folder] = []
    private(set) var labelsByMailbox: [String: [MailLabel]] = [:]
    private(set) var reminders: [Reminder] = []
    private(set) var contacts: [Contact] = []
    private(set) var notifyConfigs: [String: NotifyConfig] = [:]

    // Selection
    private(set) var list = ThreadList(
        query: ListQuery(scope: .mailbox(APIClient.allMailboxes), view: .inbox, unreadOnly: false), id: 0
    )

    var scope: MailScope {
        get { list.query.scope }
        set { if open(query(newValue, view)) { Task { await loadSelection() } } }
    }
    var view: MailView {
        get { list.query.view }
        set { if open(query(scope, newValue)) { Task { await loadSelection() } } }
    }
    var unreadOnly: Bool {
        get { list.query.unreadOnly }
        set {
            var next = list.query
            next.unreadOnly = newValue
            if open(next) { Task { await loadList(reset: true) } }
        }
    }
    /// Mail's inbox category tabs. A tab belongs to the list it was picked in.
    /// Filtering happens over the loaded pages, so `loadUntilFilled` tops the
    /// list up when a narrow bucket looks empty.
    var category: MailCategory {
        get { list.category }
        set {
            guard newValue != list.category else { return }
            list.category = newValue
            list.selection.removeAll()
            Task { await loadUntilFilled() }
        }
    }
    var selectedThreadIds: Set<String> {
        get { list.selection }
        set { list.selection = newValue }
    }
    /// The conversation open in the reader, so the list can highlight it and
    /// the reader can step to its neighbours.
    var openThreadId: String?
    /// A query handed over by Shortcuts or Siri; the list picks it up and opens
    /// its search field with it.
    var pendingSearch: String?

    /// The last hub event that can change an open conversation: one thread, or
    /// (no `threadId`) anything in a mailbox. `serial` keeps repeats distinct.
    struct ConversationChange: Equatable {
        var mailboxId: String
        var threadId: String?
        var serial: Int
    }
    private(set) var conversationChange: ConversationChange?

    // List
    var threads: [MailThread] { list.threads }
    var drafts: [Draft] { list.drafts }
    var nextCursor: String? { list.nextCursor }
    var isLoadingList: Bool { list.headLoad != nil }
    var isLoadingMore: Bool { list.moreLoad != nil }
    var listError: String? { list.error }
    private(set) var threadLabels: [String: [MessageLabelRef]] = [:]
    /// Always the counts of `scope`: cleared when it changes, and a late
    /// answer for another scope is dropped.
    private(set) var counts: FolderCountsResponse = FolderCountsResponse(counts: [:])
    /// Bumped whenever a load completes, so views can animate on real changes.
    private(set) var listGeneration = 0
    /// When the list last came back from the server — Mail's "Updated Just Now".
    private(set) var lastUpdated: Date?

    // Realtime
    private(set) var connection: ConnectionState = .offline
    /// Tracks whether the scene is foregrounded, so background events can raise
    /// a notification instead of a silent refresh.
    var isSceneActive = true

    private var streamTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?
    private var headTask: Task<Void, Never>?
    private var moreTask: Task<Void, Never>?
    /// Source of list ids and load tokens.
    private var serial = 0
    /// Set while the app is in the background, whose stream can't be trusted
    /// when it comes back.
    private var wasBackgrounded = false
    /// The Focus filter's mailbox as last applied, so a Focus moves the list
    /// once when it turns on rather than on every return to the app.
    private var appliedFocus: String?

    init(client: APIClient, app: AppModel) {
        self.client = client
        self.app = app
    }

    // ─── Derived ────────────────────────────────────────────────────────────

    var currentMailbox: MailboxSummary? {
        guard let id = scope.mailboxId, id != APIClient.allMailboxes else { return nil }
        return mailboxes.first { $0.id == id }
    }

    var currentFolder: Folder? {
        guard let id = scope.folderId else { return nil }
        return folders.first { $0.id == id }
    }

    /// Mailboxes the reader may send from.
    var writableMailboxes: [MailboxSummary] {
        mailboxes.filter { $0.canWrite && $0.type != .service }
    }

    var totalUnread: Int { mailboxes.unreadTotal }

    var pendingReminderCount: Int {
        reminders.filter { $0.status == .fired }.count
    }

    var title: String {
        if let folder = currentFolder { return folder.name }
        if scope.isAllMail, view == .inbox { return "All Mail" }
        return view.title
    }

    var subtitle: String? {
        if scope.folderId != nil { return "Filed threads" }
        if scope.isAllMail { return "Every mailbox" }
        return currentMailbox?.address
    }

    /// Labels belong to a mailbox, so they only apply inside a single-mailbox
    /// scope — "All mail" spans mailboxes that don't share a label set.
    var activeLabels: [MailLabel] {
        guard let id = currentMailbox?.id else { return [] }
        return labelsByMailbox[id] ?? []
    }

    func mailbox(id: String) -> MailboxSummary? { mailboxes.first { $0.id == id } }

    /// Read state, stars, labels, trash and spam are shared with the
    /// mailbox's other members, so changing them needs READ and WRITE (shared
    /// `canChangeState`). A read-only member is never offered them.
    func canChangeState(_ mailboxId: String) -> Bool { mailbox(id: mailboxId)?.canChangeState == true }

    /// The mailbox, once the catalogue has it: a cold launch from a
    /// notification can open a thread before the first load lands.
    func knownMailbox(id: String) async -> MailboxSummary? {
        if let found = mailbox(id: id) { return found }
        await refreshCatalogue()
        return mailbox(id: id)
    }

    /// The conversations either side of one in the list as shown, for the
    /// reader's previous/next arrows. Either is nil at the ends, or when the
    /// thread isn't in the current list at all.
    func neighbours(of threadId: String) -> (previous: MailThread?, next: MailThread?) {
        let rows = visibleThreads
        guard let index = rows.firstIndex(where: { $0.id == threadId }) else { return (nil, nil) }
        return (
            index > 0 ? rows[index - 1] : nil,
            index + 1 < rows.count ? rows[index + 1] : nil
        )
    }

    func labels(for threadId: String) -> [MessageLabelRef] { threadLabels[threadId] ?? [] }

    /// The rows the list actually shows, after the category tab, which filters
    /// nothing where the tabs aren't shown.
    var visibleThreads: [MailThread] {
        let active = activeCategory
        guard active != .all else { return threads }
        return threads.filter { active.contains($0.aiCategory) }
    }

    private var activeCategory: MailCategory { showsCategories ? category : .all }

    /// Whether a tab is hiding loaded rows.
    var isFiltered: Bool { activeCategory != .all }

    /// Categories are only meaningful where something is doing the classifying.
    /// Turning AI off doesn't un-classify mail that already arrived, so already
    /// categorised threads keep the tabs available.
    var showsCategories: Bool {
        guard view == .inbox, scope.folderId == nil else { return false }
        if threads.contains(where: { $0.aiCategory != nil }) { return true }
        if scope.isAllMail {
            return mailboxes.contains { $0.aiFeatures && !$0.excludeFromAll }
        }
        return currentMailbox?.aiFeatures ?? false
    }

    /// How many loaded threads sit in each tab, for the tab badges.
    func count(in category: MailCategory) -> Int {
        category == .all ? threads.count : threads.count { category.contains($0.aiCategory) }
    }

    func count(_ view: MailView) -> FolderCount { counts.count(view) }

    /// The views worth offering in the current scope. A mailbox the reader can
    /// only read still shows Drafts (their own) but never a send-only service box.
    var availableViews: [MailView] {
        if scope.folderId != nil { return [] }
        return [.inbox, .marked, .sent, .drafts, .spam, .trash, .all]
    }

    // ─── Lifecycle ──────────────────────────────────────────────────────────

    func start() async {
        await refreshCatalogue()
        // The last place the reader was, when it still exists, unless a Focus
        // says otherwise. One load for the whole start-up.
        let saved = loadScope().flatMap { isValid($0) ? $0 : nil }
        if let target = focusTarget() ?? saved { _ = open(query(target, .inbox)) }
        await loadSelection()
        startStream()
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
        refreshTask?.cancel()
        headTask?.cancel()
        moreTask?.cancel()
        connection = .offline
    }

    private func isValid(_ scope: MailScope) -> Bool {
        switch scope {
        case .mailbox(let id): id == APIClient.allMailboxes || mailboxes.contains { $0.id == id }
        case .folder(let id): folders.contains { $0.id == id }
        }
    }

    /// Folders have no views; they land on the one list they do have.
    private func query(_ scope: MailScope, _ view: MailView) -> ListQuery {
        ListQuery(scope: scope, view: scope.folderId == nil ? view : .inbox, unreadOnly: unreadOnly)
    }

    /// Swaps in an empty list for `query`, unless it's the one showing.
    /// Loading it is the caller's call.
    private func open(_ query: ListQuery) -> Bool {
        guard query != list.query else { return false }
        headTask?.cancel()
        moreTask?.cancel()
        if query.scope != list.query.scope {
            counts = FolderCountsResponse(counts: [:])
            saveScope(query.scope)
        }
        list = ThreadList(query: query, id: nextSerial())
        return true
    }

    private func nextSerial() -> Int {
        serial += 1
        return serial
    }

    /// Open a scope and a view together with one load — a tap on a mailbox
    /// row means "show me *this* list", and on the list already showing it
    /// means "check it again".
    func select(scope: MailScope, view: MailView) {
        _ = open(query(scope, view))
        Task { await loadSelection() }
    }

    /// The labels only decorate rows, so they never hold up the list.
    private func loadSelection() async {
        async let labels: Void = loadLabelsIfNeeded()
        await loadList(reset: true)
        await loadCounts()
        await labels
    }

    // ─── Catalogue ──────────────────────────────────────────────────────────

    /// A notification change, applied before its PUT lands so the next edit
    /// and local alerts build on it rather than on the last server copy.
    func setNotifyConfig(_ config: NotifyConfig) {
        notifyConfigs[config.mailboxId] = config
        BackgroundRefresh.cache(notifyConfigs: Array(notifyConfigs.values))
    }

    func refreshCatalogue() async {
        do {
            async let mailboxesTask = client.mailboxes()
            async let foldersTask = client.folders()
            async let remindersTask = client.reminders()
            async let configsTask = client.notifyConfigs()

            let loaded = try await mailboxesTask
            mailboxes = loaded.sorted {
                if $0.type != $1.type { return sortRank($0.type) < sortRank($1.type) }
                return $0.address.localizedCaseInsensitiveCompare($1.address) == .orderedAscending
            }
            folders = try await foldersTask
            reminders = try await remindersTask
            let configs = try await configsTask
            notifyConfigs = Dictionary(uniqueKeysWithValues: configs.map { ($0.mailboxId, $0) })
            BackgroundRefresh.cache(notifyConfigs: configs)
            MailboxSnapshot.save(mailboxes)
            Notifications.shared.setBadge(totalUnread)

            if !isValid(scope), let first = mailboxes.first {
                scope = .mailbox(mailboxes.count > 1 ? APIClient.allMailboxes : first.id)
            }
            await loadLabelsIfNeeded()
        } catch {
            app.handle(error)
        }
    }

    private func sortRank(_ type: MailboxType) -> Int {
        switch type {
        case .personal: 0
        case .group: 1
        case .temp: 2
        case .service: 3
        }
    }

    private func loadLabelsIfNeeded() async {
        guard let id = currentMailbox?.id, labelsByMailbox[id] == nil else { return }
        do {
            labelsByMailbox[id] = try await client.labels(mailboxId: id)
        } catch {
            Self.log.debug("labels failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func reloadLabels(mailboxId: String) async {
        do {
            labelsByMailbox[mailboxId] = try await client.labels(mailboxId: mailboxId)
        } catch {
            app.handle(error)
        }
    }

    func refreshFolders() async {
        do { folders = try await client.folders() } catch { app.handle(error) }
    }

    func refreshReminders() async {
        do { reminders = try await client.reminders() } catch { app.handle(error) }
    }

    /// Force the next `loadContactsIfNeeded` to hit the server.
    func invalidateContacts() { contacts = [] }

    func loadContactsIfNeeded() async {
        guard contacts.isEmpty else { return }
        do { contacts = try await client.contacts() } catch {
            Self.log.debug("contacts failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    // ─── Thread list ────────────────────────────────────────────────────────

    /// `reset` re-reads the head of the list and merges it over the loaded
    /// rows, keeping the pages below it; otherwise it loads the next page.
    func loadList(reset: Bool) async {
        if reset { await loadHead(replace: false) } else { await loadMore() }
    }

    /// Back to page 1 alone, for when local rows can no longer be trusted.
    func reloadList() async {
        moreTask?.cancel()
        list.moreLoad = nil
        await loadHead(replace: true)
    }

    private enum Page {
        case threads(ThreadListResponse)
        case drafts(DraftListResponse)
    }

    private func fetchPage(_ query: ListQuery, cursor: String?) async throws -> Page {
        if let folderId = query.scope.folderId {
            return .threads(try await client.folderThreads(folderId, cursor: cursor))
        }
        let mailboxId = query.scope.mailboxId ?? APIClient.allMailboxes
        if query.view == .drafts {
            return .drafts(try await client.drafts(mailboxId: mailboxId, cursor: cursor))
        }
        return .threads(try await client.threads(
            mailboxId: mailboxId, view: query.view, cursor: cursor, unreadOnly: query.unreadOnly
        ))
    }

    /// A change to the list a load was started for; dropped if that list has
    /// been replaced since.
    private func update(_ id: Int, _ change: (inout ThreadList) -> Void) {
        guard list.id == id else { return }
        change(&list)
    }

    private func loadHead(replace: Bool) async {
        headTask?.cancel()
        let id = list.id, query = list.query, token = nextSerial()
        list.headLoad = token
        list.error = nil
        let task = Task {
            defer { update(id) { if $0.headLoad == token { $0.headLoad = nil } } }
            do {
                let page = try await fetchPage(query, cursor: nil)
                guard !Task.isCancelled, list.id == id else { return }
                switch page {
                case .drafts(let response):
                    list.drafts = response.drafts
                    list.nextCursor = response.nextCursor
                case .threads(let response):
                    if replace {
                        list.threads = response.threads
                        list.nextCursor = response.nextCursor
                    } else {
                        mergeHead(response)
                    }
                    await adopt(response.threads)
                }
                listGeneration += 1
                lastUpdated = .now
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, list.id == id else { return }
                list.error = error.localizedDescription
                app.handle(error)
            }
        }
        headTask = task
        await task.value
        if !task.isCancelled { await loadUntilFilled() }
    }

    private func loadMore() async {
        guard let cursor = list.nextCursor, list.moreLoad == nil else { return }
        let id = list.id, query = list.query, token = nextSerial()
        list.moreLoad = token
        let task = Task {
            defer { update(id) { if $0.moreLoad == token { $0.moreLoad = nil } } }
            do {
                let page = try await fetchPage(query, cursor: cursor)
                guard !Task.isCancelled, list.id == id else { return }
                switch page {
                case .drafts(let response):
                    let known = Set(list.drafts.map(\.id))
                    list.drafts += response.drafts.filter { !known.contains($0.id) }
                    list.nextCursor = response.nextCursor
                case .threads(let response):
                    let known = Set(list.threads.map(\.id))
                    list.threads += response.threads.filter { !known.contains($0.id) }
                    list.nextCursor = response.nextCursor
                    await adopt(response.threads)
                }
                listGeneration += 1
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, list.id == id else { return }
                app.handle(error)
            }
        }
        moreTask = task
        await task.value
    }

    private func adopt(_ fetched: [MailThread]) async {
        await loadLabels(for: fetched.map(\.id))
        SpotlightIndex.index(fetched) { [weak self] id in
            self?.mailbox(id: id)?.address
        }
    }

    /// Lays a fresh page 1 over the loaded list. Only rows that sort inside
    /// page 1's range can be judged gone; older loaded rows stay, and so does
    /// the cursor past them.
    private func mergeHead(_ page: ThreadListResponse) {
        guard page.nextCursor != nil, let last = page.threads.last else {
            list.threads = page.threads
            list.nextCursor = page.nextCursor
            return
        }
        let fresh = Set(page.threads.map(\.id))
        let tail = list.threads.filter { !fresh.contains($0.id) && Self.sortsBelow($0, last) }
        list.threads = page.threads + tail
        if tail.isEmpty { list.nextCursor = page.nextCursor }
    }

    /// The server's list order: newest `lastMsgAt` first, then id descending.
    private static func sortsBelow(_ a: MailThread, _ b: MailThread) -> Bool {
        a.lastMsgAt != b.lastMsgAt ? a.lastMsgAt < b.lastMsgAt : a.id < b.id
    }

    /// Puts a row back where the server would list it, if that place is loaded
    /// and the list is still the one it was taken from.
    private func reinsert(_ thread: MailThread, into id: Int) {
        update(id) { list in
            guard !list.threads.contains(where: { $0.id == thread.id }) else { return }
            let index = list.threads.firstIndex { Self.sortsBelow($0, thread) } ?? list.threads.count
            guard index < list.threads.count || list.nextCursor == nil else { return }
            list.threads.insert(thread, at: index)
        }
    }

    /// Keep pulling pages while the selected category has too little to show.
    /// Bounded so a category with nothing in it can't walk the whole mailbox;
    /// past that the list offers to load more.
    private func loadUntilFilled(minimum: Int = 12, maxPages: Int = 4) async {
        let id = list.id
        var pages = 0
        while list.id == id, isFiltered, visibleThreads.count < minimum, nextCursor != nil, pages < maxPages {
            if isLoadingMore, let moreTask { await moreTask.value } else { await loadMore() }
            pages += 1
        }
    }

    /// Rows only trigger this as they appear, so it must not skip for a head
    /// refresh in flight: the two merge, and a skipped row never asks again.
    func loadMoreIfNeeded(currentItem id: String) async {
        guard nextCursor != nil, !isLoadingMore else { return }
        let items = view == .drafts ? drafts.map(\.id) : visibleThreads.map(\.id)
        // Prefetch a screenful early rather than at the very last row.
        guard let index = items.firstIndex(of: id), index >= items.count - 8 else { return }
        await loadMore()
    }

    /// The next page, on request: a category filters loaded rows only, so
    /// the list can end before the server's does.
    func loadMoreNow() async { await loadMore() }

    func loadLabels(for ids: [String]) async {
        guard !ids.isEmpty else { return }
        do {
            let fetched = try await client.labels(forThreads: ids)
            threadLabels.merge(fetched) { _, new in new }
        } catch {
            Self.log.debug("thread labels failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func loadCounts() async {
        let scope = scope
        guard scope.folderId == nil else { return }
        do {
            let loaded = try await client.folderCounts(mailboxId: scope.mailboxId ?? APIClient.allMailboxes)
            if scope == self.scope { counts = loaded }
        } catch {
            Self.log.debug("counts failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func refreshEverything() async {
        await refreshCatalogue()
        await loadList(reset: true)
        await loadCounts()
    }

    // ─── Thread actions ─────────────────────────────────────────────────────

    func setRead(_ thread: MailThread, read: Bool) async {
        guard canChangeState(thread.mailboxId) else { return }
        applyLocally(threadId: thread.id) { $0.unreadCount = read ? 0 : max($0.unreadCount, 1) }
        if read { Notifications.shared.dismiss(threadId: thread.id) }
        do {
            try await writeRead(threadId: thread.id, read: read)
            adjustUnread(
                mailboxId: thread.mailboxId, by: read ? -1 : 1,
                onlyIf: thread.isUnread == read && !thread.trashed && !thread.spam
            )
            await loadCounts()
        } catch {
            applyLocally(threadId: thread.id) { $0.unreadCount = thread.unreadCount }
            app.handle(error)
        }
    }

    /// Callers check `canChangeState` first: the server refuses a read-only member.
    func writeRead(threadId: String, read: Bool) async throws {
        _ = try await client.patchThread(threadId, read: read)
    }

    /// Trash also lists live conversations that hold a message trashed on its
    /// own: a trashed thread goes whole, a live one loses only those messages.
    nonisolated static func purgeTrash(_ threadId: String, trashed: Bool, client: APIClient) async throws {
        if trashed {
            try await client.deleteThread(threadId)
            return
        }
        for message in try await client.thread(threadId).messages where message.isTrashed {
            try await client.deleteMessage(message.id)
        }
    }

    func trash(_ thread: MailThread) async {
        await move(thread, label: "Moved to Trash") {
            try await self.client.patchThread(thread.id, trashed: true)
        }
    }

    func restore(_ thread: MailThread) async {
        await move(thread, label: "Restored") {
            try await self.client.patchThread(thread.id, trashed: false, spam: false)
        }
    }

    func markSpam(_ thread: MailThread, spam: Bool) async {
        await move(thread, label: spam ? "Reported as spam" : "Not spam") {
            try await self.client.patchThread(thread.id, spam: spam)
        }
    }

    func deleteForever(_ thread: MailThread) async {
        let listId = list.id
        removeLocally(threadId: thread.id)
        do {
            try await Self.purgeTrash(thread.id, trashed: thread.trashed, client: client)
            app.show("Deleted permanently.", kind: .success)
            await refreshUnread()
            await loadCounts()
        } catch {
            app.handle(error)
            reinsert(thread, into: listId)
            await loadList(reset: true)
        }
    }

    /// Optimistic move with a one-tap undo, shared by trash/spam/restore.
    /// Marking spam clears trash on the server and vice versa, so undo writes
    /// both flags back as they were.
    private func move(
        _ thread: MailThread,
        label: String,
        action: @escaping @MainActor @Sendable () async throws -> Void
    ) async {
        let listId = list.id
        removeLocally(threadId: thread.id)
        do {
            try await action()
            await refreshUnread()
            await loadCounts()
            app.show(label, kind: .success) { [weak self] in
                guard let self else { return }
                do {
                    try await self.client.patchThread(thread.id, trashed: thread.trashed, spam: thread.spam)
                    self.reinsert(thread, into: listId)
                    await self.loadList(reset: true)
                    await self.refreshUnread()
                    await self.loadCounts()
                } catch {
                    self.app.handle(error)
                }
            }
        } catch {
            app.handle(error)
            reinsert(thread, into: listId)
            await loadList(reset: true)
        }
    }

    func markAllRead() async {
        guard let mailboxId = scope.mailboxId else { return }
        await markAllRead(mailboxId: mailboxId, view: view)
    }

    func markAllRead(mailboxId: String, view: MailView = .inbox) async {
        guard mailboxId == APIClient.allMailboxes || canChangeState(mailboxId) else { return }
        do {
            try await client.markAllRead(mailboxId: mailboxId, view: view)
            // The refresh only re-reads page 1; rows below it are this list too.
            if scope.mailboxId == mailboxId, self.view == view {
                for index in list.threads.indices where canChangeState(list.threads[index].mailboxId) {
                    list.threads[index].unreadCount = 0
                }
            }
            await Notifications.shared.dismissAll(mailboxId: mailboxId)
            await refreshEverything()
            app.show("Marked everything read.", kind: .success)
        } catch {
            app.handle(error)
        }
    }

    /// `marked` is a message-level flag: a thread is starred while any live
    /// message is. Unstarring clears every one of them; starring marks the
    /// newest. The list rows don't carry message ids, hence the fetch.
    func toggleStar(_ thread: MailThread) async {
        guard canChangeState(thread.mailboxId) else { return }
        do {
            let live = try await client.thread(thread.id).messages.filter { !$0.isTrashed }
            let marked = live.filter(\.isStarred)
            let starred = marked.isEmpty
            if starred {
                guard let newest = live.max(by: { $0.date < $1.date }) else { return }
                try await client.patchMessage(newest.id, starred: true)
            } else {
                for message in marked { try await client.patchMessage(message.id, starred: false) }
                if view == .marked { removeLocally(threadId: thread.id) }
            }
            // Rows don't carry a starred flag, so the button can't say which way it went.
            app.show(starred ? "Starred." : "Unstarred.", kind: .success)
            await loadCounts()
        } catch {
            app.handle(error)
        }
    }

    func file(_ threadIds: [String], into folder: Folder) async {
        let listId = list.id
        let taken = threads.filter { threadIds.contains($0.id) }
        for id in threadIds { removeLocally(threadId: id) }
        do {
            try await client.fileThreads(threadIds, into: folder.id)
            await refreshFolders()
            await refreshUnread()
            await loadCounts()
            app.show("Moved to \(folder.name).", kind: .success)
        } catch {
            app.handle(error)
            for thread in taken { reinsert(thread, into: listId) }
            await loadList(reset: true)
        }
    }

    func unfile(_ thread: MailThread, from folder: Folder) async {
        let listId = list.id
        removeLocally(threadId: thread.id)
        do {
            try await client.unfileThread(thread.id, from: folder.id)
            await refreshFolders()
            await refreshUnread()
            app.show("Removed from \(folder.name).", kind: .success)
        } catch {
            app.handle(error)
            reinsert(thread, into: listId)
            await loadList(reset: true)
        }
    }

    func toggleLabel(_ label: MailLabel, on thread: MailThread) async {
        if threadLabels[thread.id] == nil { await loadLabels(for: [thread.id]) }
        let applied = labels(for: thread.id).contains { $0.id == label.id }
        do {
            if applied {
                try await client.removeLabel(label.id, fromThread: thread.id)
                threadLabels[thread.id]?.removeAll { $0.id == label.id }
            } else {
                try await client.applyLabel(label.id, toThread: thread.id)
                threadLabels[thread.id, default: []].append(
                    MessageLabelRef(id: label.id, name: label.name, color: label.color)
                )
            }
        } catch {
            app.handle(error)
        }
    }

    // ─── Bulk selection ─────────────────────────────────────────────────────

    var selectedThreads: [MailThread] {
        visibleThreads.filter { selectedThreadIds.contains($0.id) }
    }

    func toggleSelection(_ id: String) {
        if selectedThreadIds.contains(id) { selectedThreadIds.remove(id) } else { selectedThreadIds.insert(id) }
    }

    func clearSelection() { list.selection.removeAll() }

    func bulkRead(_ read: Bool) async {
        let targets = selectedThreads.filter { canChangeState($0.mailboxId) }
        clearSelection()
        for thread in targets {
            applyLocally(threadId: thread.id) { $0.unreadCount = read ? 0 : max($0.unreadCount, 1) }
            if read { Notifications.shared.dismiss(threadId: thread.id) }
        }
        do {
            for thread in targets { try await writeRead(threadId: thread.id, read: read) }
            await refreshCatalogue()
            await loadCounts()
        } catch {
            app.handle(error)
            await reloadList()
        }
    }

    func bulkTrash() async {
        let listId = list.id
        let targets = selectedThreads
        clearSelection()
        for thread in targets { removeLocally(threadId: thread.id) }
        do {
            for thread in targets { try await client.patchThread(thread.id, trashed: true) }
            await refreshUnread()
            await loadCounts()
            app.show("Moved \(targets.count) to Trash.", kind: .success) { [weak self] in
                guard let self else { return }
                for thread in targets {
                    guard (try? await self.client.patchThread(thread.id, trashed: thread.trashed, spam: thread.spam)) != nil
                    else { continue }
                    self.reinsert(thread, into: listId)
                }
                await self.loadList(reset: true)
                await self.refreshUnread()
                await self.loadCounts()
            }
        } catch {
            app.handle(error)
            await reloadList()
        }
    }

    func bulkStar() async {
        let targets = selectedThreads.filter { canChangeState($0.mailboxId) }
        clearSelection()
        do {
            for thread in targets {
                let live = try await client.thread(thread.id).messages.filter { !$0.isTrashed }
                guard !live.contains(where: \.isStarred),
                      let newest = live.max(by: { $0.date < $1.date })
                else { continue }
                try await client.patchMessage(newest.id, starred: true)
            }
            await loadCounts()
        } catch {
            app.handle(error)
        }
    }

    func bulkRestore() async {
        let targets = selectedThreads
        clearSelection()
        for thread in targets { removeLocally(threadId: thread.id) }
        do {
            for thread in targets { try await client.patchThread(thread.id, trashed: false, spam: false) }
            await refreshUnread()
            await loadCounts()
            app.show("Restored \(targets.count).", kind: .success)
        } catch {
            app.handle(error)
            await reloadList()
        }
    }

    func bulkDeleteForever() async {
        let targets = selectedThreads
        clearSelection()
        for thread in targets { removeLocally(threadId: thread.id) }
        do {
            for thread in targets { try await Self.purgeTrash(thread.id, trashed: thread.trashed, client: client) }
            await refreshUnread()
            await loadCounts()
            app.show("Deleted \(targets.count) permanently.", kind: .success)
        } catch {
            app.handle(error)
            await reloadList()
        }
    }

    func bulkSpam(_ spam: Bool = true) async {
        let targets = selectedThreads
        clearSelection()
        for thread in targets { removeLocally(threadId: thread.id) }
        do {
            for thread in targets { try await client.patchThread(thread.id, spam: spam) }
            await refreshUnread()
            await loadCounts()
            app.show(spam ? "Reported \(targets.count) as spam." : "Moved \(targets.count) to Inbox.", kind: .success)
        } catch {
            app.handle(error)
            await reloadList()
        }
    }

    // ─── Drafts ─────────────────────────────────────────────────────────────

    func deleteDraft(_ draft: Draft) async {
        list.drafts.removeAll { $0.id == draft.id }
        do {
            try await client.deleteDraft(draft.id)
            await loadCounts()
        } catch {
            app.handle(error)
            await reloadList()
        }
    }

    func cancelSchedule(_ draft: Draft) async {
        do {
            try await client.cancelScheduledDraft(draft.id)
            await loadList(reset: true)
            app.show("Send cancelled — kept as a draft.", kind: .success)
        } catch {
            app.handle(error)
        }
    }

    // ─── Reminders ──────────────────────────────────────────────────────────

    func dismissReminder(_ reminder: Reminder) async {
        reminders.removeAll { $0.id == reminder.id }
        do { try await client.dismissReminder(reminder.id) } catch { app.handle(error) }
    }

    func deleteReminder(_ reminder: Reminder) async {
        reminders.removeAll { $0.id == reminder.id }
        do { try await client.deleteReminder(reminder.id) } catch { app.handle(error) }
    }

    // ─── Local list mutations ───────────────────────────────────────────────

    private func applyLocally(threadId: String, _ mutate: (inout MailThread) -> Void) {
        guard let index = list.threads.firstIndex(where: { $0.id == threadId }) else { return }
        mutate(&list.threads[index])
    }

    private func removeLocally(threadId: String) {
        if let thread = threads.first(where: { $0.id == threadId }) {
            SpotlightIndex.remove(threadId: threadId, mailboxId: thread.mailboxId)
        }
        list.threads.removeAll { $0.id == threadId }
        list.selection.remove(threadId)
    }

    /// The sidebar unread leaves out trashed, spam and filed threads, so a move
    /// shifts it in ways the moved row alone can't tell; re-read it.
    private func refreshUnread() async {
        guard let loaded = try? await client.mailboxes() else { return }
        for mailbox in loaded {
            guard let index = mailboxes.firstIndex(where: { $0.id == mailbox.id }) else { continue }
            mailboxes[index].unread = mailbox.unread
        }
        Notifications.shared.setBadge(totalUnread)
    }

    private func adjustUnread(mailboxId: String, by delta: Int, onlyIf condition: Bool) {
        guard condition, let index = mailboxes.firstIndex(where: { $0.id == mailboxId }) else { return }
        mailboxes[index].unread = max(0, mailboxes[index].unread + delta)
        Notifications.shared.setBadge(totalUnread)
    }

    /// Called by the thread reader when it marks messages seen, so the list and
    /// the sidebar badge track without a round-trip.
    func noteThreadRead(_ threadId: String, mailboxId: String) {
        guard let thread = threads.first(where: { $0.id == threadId }), thread.isUnread else { return }
        applyLocally(threadId: threadId) { $0.unreadCount = 0 }
        adjustUnread(mailboxId: mailboxId, by: -1, onlyIf: !thread.trashed && !thread.spam)
        Notifications.shared.dismiss(threadId: threadId)
    }

    // ─── Realtime ───────────────────────────────────────────────────────────

    private func startStream() {
        streamTask?.cancel()
        connection = .connecting
        let stream = EventStream(client: client)
        streamTask = Task { [weak self] in
            for await signal in stream.signals() {
                guard let self else { return }
                switch signal {
                case .connected:
                    self.connection = .live
                    // Whatever was announced while there was no stream is
                    // lost, so every connect catches up.
                    self.scheduleRefresh(after: .zero)
                case .disconnected:
                    self.connection = .connecting
                case .unauthorized:
                    self.connection = .offline
                    self.app.signOut()
                    return
                case .event(let event):
                    await self.handle(event)
                }
            }
            self?.connection = .offline
        }
    }

    /// A Focus can turn on while the app is in the background, so the filter is
    /// re-read on the way back in, not just at launch.
    func applyFocusFilter() {
        if let target = focusTarget() { scope = target }
    }

    /// The Focus's mailbox when it differs from the one last applied.
    private func focusTarget() -> MailScope? {
        let focused = FocusFilterState.focusedMailboxId
        guard focused != appliedFocus else { return nil }
        appliedFocus = focused
        guard let focused, isValid(.mailbox(focused)) else { return nil }
        return .mailbox(focused)
    }

    /// iOS tears down long-lived connections while the app is suspended, and
    /// the stream can't tell: back from the background it starts over, and
    /// its connect catches the list up.
    func sceneBecameActive() {
        isSceneActive = true
        applyFocusFilter()
        if wasBackgrounded || streamTask == nil {
            startStream()
        } else {
            scheduleRefresh(after: .zero)
        }
        wasBackgrounded = false
        Task { await PushRegistration.shared.checkServer(client) }
        // Codes expire while the app is away; drop the stale ones so the
        // QuickType bar never offers something that no longer works.
        Task { await CodeVault.prune() }
    }

    func sceneWentBackground() {
        isSceneActive = false
        wasBackgrounded = true
        BackgroundRefresh.schedule()
    }

    private func handle(_ event: HubEvent) async {
        switch event {
        case .ping, .unknown:
            return

        case .newMessage(let mailboxId, _, let threadId):
            noteConversationChange(mailboxId: mailboxId, threadId: threadId)
            scheduleRefresh()
            await handleNewMail(mailboxId: mailboxId, threadId: threadId)

        case .messageSent(let mailboxId, _, let threadId), .threadUpdated(let mailboxId, let threadId):
            noteConversationChange(mailboxId: mailboxId, threadId: threadId)
            scheduleRefresh()

        case .mailboxChanged(let mailboxId):
            noteConversationChange(mailboxId: mailboxId, threadId: nil)
            scheduleRefresh()

        case .threadRead(_, let threadId, let read):
            if read { Notifications.shared.dismiss(threadId: threadId) }
            applyLocally(threadId: threadId) { $0.unreadCount = read ? 0 : max($0.unreadCount, 1) }
            scheduleRefresh()

        case .mailboxRead(let mailboxId):
            await Notifications.shared.dismissAll(mailboxId: mailboxId)
            scheduleRefresh()

        case .mailboxExpired(let mailboxId):
            mailboxes.removeAll { $0.id == mailboxId }
            if scope.mailboxId == mailboxId {
                scope = .mailbox(APIClient.allMailboxes)
            }
            app.show("A disposable mailbox expired.", kind: .info)

        case .scheduledSendFailed(_, let draftId, let error):
            Notifications.shared.sendFailed(draftId: draftId, error: error)
            app.show("Scheduled send failed: \(error)", kind: .failure)
            scheduleRefresh()

        case .reminderFired(let reminderId, let mailboxId, let threadId, let subject, let note):
            Notifications.shared.reminderFired(
                reminderId: reminderId, mailboxId: mailboxId,
                threadId: threadId, subject: subject, note: note
            )
            await refreshReminders()
        }
    }

    private func noteConversationChange(mailboxId: String, threadId: String?) {
        conversationChange = ConversationChange(
            mailboxId: mailboxId, threadId: threadId, serial: (conversationChange?.serial ?? 0) + 1
        )
    }

    /// One refresh per burst: delivery fans out several events per message.
    private func scheduleRefresh(after delay: Duration = .milliseconds(600)) {
        refreshTask?.cancel()
        refreshTask = Task { [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard !Task.isCancelled, let self else { return }
            await self.refreshCatalogue()
            await self.loadList(reset: true)
            await self.loadCounts()
        }
    }

    /// One fetch of the new message serves both jobs: raising an alert when the
    /// app isn't frontmost, and pulling out a verification code for AutoFill.
    private func handleNewMail(mailboxId: String, threadId: String) async {
        let config = notifyConfigs[mailboxId] ?? .unsaved
        let wantsAlert = !isSceneActive && !config.isOff
            && !FocusFilterState.silences(mailboxId: mailboxId)
        do {
            let detail = try await client.thread(threadId)
            guard let newest = detail.messages.filter(\.isInbound).max(by: { $0.date < $1.date })
            else { return }

            await captureVerificationCode(in: newest)

            guard wantsAlert else { return }
            let level = config.level(for: newest.aiPriority)
            Notifications.shared.newMail(
                threadId: threadId,
                mailboxId: mailboxId,
                sender: newest.sender.displayName,
                subject: newest.displaySubject,
                preview: newest.aiSummary?.nilIfBlank ?? newest.snippet,
                level: level
            )
            if level != .none { BackgroundRefresh.noteAnnounced(lastMsgAt: detail.thread.lastMsgAt) }
        } catch {
            Self.log.debug("new-mail lookup failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Pull a one-time code out of an inbound message and offer it to iOS's
    /// AutoFill, so it turns up in the QuickType bar of whatever asked for it.
    /// Everything about this is best-effort: no code, no harm.
    func captureVerificationCode(in message: Message) async {
        guard message.isInbound, case let (code, domain)? = message.verificationCode else { return }

        let found = VerificationCode(
            id: UUID().uuidString,
            code: code,
            domain: domain,
            service: VerificationCode.serviceName(forDomain: domain, fromName: message.fromName),
            subject: message.displaySubject,
            messageId: message.id,
            mailboxId: message.mailboxId,
            receivedAt: message.date
        )
        guard await CodeVault.add(found) else { return }
        Self.log.debug("captured a verification code for \(domain, privacy: .public)")
        if isSceneActive {
            app.show("Code \(code) from \(found.service) is ready to AutoFill.", kind: .success)
        }
    }

    // ─── Scope persistence ──────────────────────────────────────────────────

    /// Per account: someone else signing in on this device starts from their
    /// own last place, not from a mailbox the two happen to share.
    private var scopeKey: String? { app.user.map { "cfmail.scope.\($0.id)" } }

    private func saveScope(_ scope: MailScope) {
        guard let scopeKey, let data = try? JSONEncoder().encode(scope) else { return }
        UserDefaults.standard.set(data, forKey: scopeKey)
    }

    private func loadScope() -> MailScope? {
        guard let scopeKey, let data = UserDefaults.standard.data(forKey: scopeKey) else { return nil }
        return try? JSONDecoder().decode(MailScope.self, from: data)
    }
}
