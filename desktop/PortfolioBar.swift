import AppKit

struct PortfolioBarSpark: Decodable {
    let prices: [Double?]
    let vwap: [Double?]
    let prevClose: Double?
}

struct PortfolioBarQuote: Decodable {
    let id: String
    let symbol: String
    let name: String
    let price: Double?
    let dayChangePct: Double?
    let mainNetInflow: Double?
    let intraday: PortfolioBarSpark?
}

struct PortfolioBarResponse: Decodable {
    let quotes: [PortfolioBarQuote]
    let indices: [PortfolioBarQuote]
    let indicesReady: Bool
}

final class PortfolioBarController: NSObject {
    private lazy var statusItem: NSStatusItem = {
        UserDefaults.standard.set(true, forKey: "NSStatusItemForceNeverClip")
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.autosaveName = "LivermorePortfolio"
        item.isVisible = true
        return item
    }()
    private let popover = NSPopover()
    private let list = PortfolioBarViewController()
    private let origin: URL
    private weak var mainWindow: NSWindow?
    private let onOpen: (String) -> Void
    private var timer: Timer?
    private var task: URLSessionDataTask?
    private var outsideMonitor: Any?
    private var localMonitor: Any?

    init(origin: URL, mainWindow: NSWindow, onOpen: @escaping (String) -> Void) {
        self.origin = origin
        self.mainWindow = mainWindow
        self.onOpen = onOpen
        super.init()
    }

    func install() {
        guard let button = statusItem.button else { return }
        button.image = menuBarIcon()
        button.imagePosition = .imageOnly
        button.imageScaling = .scaleProportionallyDown
        button.title = ""
        statusItem.length = NSStatusItem.squareLength
        button.target = self
        button.action = #selector(toggle)
        button.toolTip = "持仓行情"
        popover.behavior = .applicationDefined
        popover.animates = true
        popover.contentViewController = list
        list.onOpen = { [weak self] view in
            self?.close()
            self?.onOpen(view)
        }
        list.onLayoutChange = { [weak self] in
            guard let self else { return }
            self.popover.contentSize = self.list.preferredContentSize
        }
    }

    @objc func toggle() {
        if popover.isShown { close(); return }
        guard let button = statusItem.button else { return }
        let wasActive = NSApp.isActive
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        if !wasActive {
            DispatchQueue.main.async { [weak self] in self?.mainWindow?.orderBack(nil) }
        }
        watchOutsideClicks()
        refresh()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.refresh() }
    }

    private func close() {
        timer?.invalidate()
        timer = nil
        task?.cancel()
        if let outsideMonitor { NSEvent.removeMonitor(outsideMonitor) }
        if let localMonitor { NSEvent.removeMonitor(localMonitor) }
        outsideMonitor = nil
        localMonitor = nil
        popover.performClose(nil)
    }

    private func watchOutsideClicks() {
        if outsideMonitor == nil {
            outsideMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
                self?.close()
            }
        }
        if localMonitor == nil {
            localMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
                guard let self, self.popover.isShown else { return event }
                let statusWindow = self.statusItem.button?.window
                let popoverWindow = self.popover.contentViewController?.view.window
                if event.window === statusWindow || event.window === popoverWindow { return event }
                self.close()
                return event
            }
        }
    }

    private func refresh() {
        let url = origin.appendingPathComponent("api/portfolio/bar")
        task?.cancel()
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        task = URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            let decoded = data.flatMap { try? JSONDecoder().decode(PortfolioBarResponse.self, from: $0) }
            DispatchQueue.main.async {
                guard let self, self.popover.isShown else { return }
                if let decoded {
                    self.list.loadViewIfNeeded()
                    self.list.render(decoded)
                    self.popover.contentSize = self.list.preferredContentSize
                } else {
                    self.list.showUnavailable()
                }
            }
        }
        task?.resume()
    }

    private func menuBarIcon() -> NSImage? {
        guard let source = NSApp.applicationIconImage ?? Bundle.main.image(forResource: "Livermore") else { return nil }
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: 36, pixelsHigh: 36, bitsPerSample: 8, samplesPerPixel: 4,
            hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { return source }
        rep.size = NSSize(width: 18, height: 18)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSGraphicsContext.current?.imageInterpolation = .high
        source.draw(in: NSRect(x: 0, y: 0, width: 18, height: 18), from: .zero, operation: .sourceOver, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        let image = NSImage(size: NSSize(width: 18, height: 18))
        image.addRepresentation(rep)
        image.isTemplate = false
        return image
    }
}

final class PortfolioBarViewController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    var onOpen: ((String) -> Void)?
    var onLayoutChange: (() -> Void)?
    private let tabs = NSSegmentedControl(labels: ["持仓", "指数"], trackingMode: .selectOne, target: nil, action: nil)
    private let table = NSTableView()
    private let scroll = NSScrollView()
    private let emptyLabel = NSTextField(labelWithString: "正在读取持仓…")
    private var quotes: [PortfolioBarQuote] = []
    private var indices: [PortfolioBarQuote] = []
    private var indicesReady = false
    private var signature = ""
    private var hasQuotes = false

    private var showingIndices: Bool { tabs.selectedSegment == 1 }
    private var visibleQuotes: [PortfolioBarQuote] { showingIndices ? indices : quotes }

    override func loadView() {
        let root = NSView()
        view = root

        tabs.selectedSegment = 0
        tabs.segmentDistribution = .fillEqually
        tabs.target = self
        tabs.action = #selector(switchTab)
        tabs.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(tabs)

        addColumn("name", title: "名称", width: BarColumns.name, alignment: .left)
        addColumn("spark", title: "分时", width: BarColumns.spark, alignment: .center)
        addColumn("price", title: "价格", width: BarColumns.price, alignment: .right)
        addColumn("change", title: "涨幅", width: BarColumns.change, alignment: .right)
        addColumn("flow", title: "主力净流入", width: BarColumns.flow, alignment: .right)
        table.columnAutoresizingStyle = .noColumnAutoresizing
        table.style = .plain
        table.rowHeight = 44
        table.intercellSpacing = NSSize(width: 0, height: 0)
        table.backgroundColor = .clear
        table.usesAlternatingRowBackgroundColors = false
        table.selectionHighlightStyle = .none
        table.focusRingType = .none
        table.headerView = NSTableHeaderView(frame: NSRect(x: 0, y: 0, width: 0, height: 28))
        table.dataSource = self
        table.delegate = self
        table.target = self
        table.action = #selector(openSelected)
        table.doubleAction = #selector(openSelected)

        scroll.documentView = table
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.drawsBackground = false
        scroll.automaticallyAdjustsContentInsets = false
        scroll.contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: 4, right: 0)
        scroll.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(scroll)

        emptyLabel.font = .systemFont(ofSize: 12)
        emptyLabel.textColor = .secondaryLabelColor
        emptyLabel.alignment = .center
        emptyLabel.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(emptyLabel)

        NSLayoutConstraint.activate([
            tabs.leadingAnchor.constraint(equalTo: root.leadingAnchor, constant: 12),
            tabs.trailingAnchor.constraint(equalTo: root.trailingAnchor, constant: -12),
            tabs.topAnchor.constraint(equalTo: root.topAnchor, constant: 10),
            tabs.heightAnchor.constraint(equalToConstant: 26),
            scroll.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: tabs.bottomAnchor, constant: 6),
            scroll.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            emptyLabel.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            emptyLabel.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
        ])
        preferredContentSize = NSSize(width: tableWidth, height: 210)
    }

    func render(_ response: PortfolioBarResponse) {
        let next = (response.quotes + response.indices).map { "\($0.id)|\($0.price ?? -1)|\($0.dayChangePct ?? -999)|\($0.mainNetInflow ?? -1)|\(sparkToken($0.intraday))" }.joined(separator: ";") + "|\(response.indicesReady)"
        guard next != signature else { return }
        signature = next
        quotes = response.quotes
        indices = response.indices
        indicesReady = response.indicesReady
        hasQuotes = !quotes.isEmpty
        showCurrentList()
    }

    func showUnavailable() {
        guard !hasQuotes else { return }
        emptyLabel.stringValue = "行情暂时读不到"
        emptyLabel.isHidden = false
        preferredContentSize = NSSize(width: tableWidth, height: 188)
        onLayoutChange?()
    }

    @objc private func switchTab() {
        showCurrentList()
    }

    private func showCurrentList() {
        let rows = visibleQuotes
        if showingIndices {
            emptyLabel.stringValue = indicesReady ? "暂无指数" : "正在读取指数…"
        } else {
            emptyLabel.stringValue = quotes.isEmpty ? "还没有持仓" : ""
        }
        emptyLabel.isHidden = !rows.isEmpty
        table.reloadData()
        preferredContentSize = NSSize(width: tableWidth, height: contentHeight(rows: max(rows.count, 1)))
        onLayoutChange?()
    }

    func numberOfRows(in tableView: NSTableView) -> Int { visibleQuotes.count }

    func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
        let view = tableView.makeView(withIdentifier: QuoteTableRow.identifier, owner: self) as? QuoteTableRow ?? QuoteTableRow()
        view.identifier = QuoteTableRow.identifier
        return view
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        let quote = visibleQuotes[row]
        switch tableColumn?.identifier.rawValue {
        case "name":
            let cell = tableView.makeView(withIdentifier: NameCell.identifier, owner: self) as? NameCell ?? NameCell()
            cell.identifier = NameCell.identifier
            cell.textField?.stringValue = quote.name
            cell.symbolField.stringValue = quote.symbol
            return cell
        case "spark":
            let cell = tableView.makeView(withIdentifier: SparkCell.identifier, owner: self) as? SparkCell ?? SparkCell()
            cell.identifier = SparkCell.identifier
            cell.spark = quote.intraday
            return cell
        case "price":
            return numberCell(tableView, text: formatPrice(quote.price), color: quoteColor(quote.dayChangePct), identifier: "price-cell")
        case "change":
            return numberCell(tableView, text: formatChange(quote.dayChangePct), color: quoteColor(quote.dayChangePct), identifier: "change-cell")
        default:
            let text = formatFlow(quote.mainNetInflow)
            let color = quote.mainNetInflow == nil ? NSColor.secondaryLabelColor : quoteColor(quote.mainNetInflow)
            return numberCell(tableView, text: text, color: color, identifier: "flow-cell")
        }
    }

    @objc private func openSelected() {
        guard table.clickedRow >= 0 else { return }
        onOpen?(showingIndices ? "indices" : "portfolio")
    }

    private var tableWidth: CGFloat { BarColumns.width }

    private func sparkToken(_ spark: PortfolioBarSpark?) -> String {
        guard let spark else { return "-" }
        let numbers = spark.prices.compactMap { $0 }
        guard !numbers.isEmpty else { return "0" }
        return "\(numbers.count)|\(numbers.reduce(0, +))|\(spark.prevClose ?? -1)"
    }

    private func contentHeight(rows: Int) -> CGFloat {
        min(560, 52 + 28 + CGFloat(rows) * table.rowHeight + 8)
    }

    private func addColumn(_ id: String, title: String, width: CGFloat, alignment: NSTextAlignment) {
        let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(id))
        column.width = width
        column.minWidth = width
        column.maxWidth = width
        column.resizingMask = []
        let header = QuoteHeaderCell(textCell: title)
        header.alignment = alignment
        column.headerCell = header
        table.addTableColumn(column)
    }

    private func numberCell(_ tableView: NSTableView, text: String, color: NSColor, identifier: String) -> NumberCell {
        let id = NSUserInterfaceItemIdentifier(identifier)
        let cell = tableView.makeView(withIdentifier: id, owner: self) as? NumberCell ?? NumberCell()
        cell.identifier = id
        cell.textField?.stringValue = text
        cell.textField?.textColor = color
        return cell
    }
}

private final class QuoteHeaderCell: NSTableHeaderCell {
    override func draw(withFrame cellFrame: NSRect, in controlView: NSView) {
        NSColor.separatorColor.withAlphaComponent(0.7).setFill()
        NSRect(x: cellFrame.minX, y: cellFrame.maxY - 1, width: cellFrame.width, height: 1).fill()
        let style = NSMutableParagraphStyle()
        style.alignment = alignment
        style.lineBreakMode = .byTruncatingTail
        let inset = cellFrame.insetBy(dx: 8, dy: 0)
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11, weight: .medium),
            .foregroundColor: NSColor.secondaryLabelColor,
            .paragraphStyle: style,
        ]
        let text = stringValue as NSString
        let size = text.size(withAttributes: attributes)
        text.draw(in: NSRect(x: inset.minX, y: inset.midY - size.height / 2, width: inset.width, height: size.height), withAttributes: attributes)
    }
}

private final class QuoteTableRow: NSTableRowView {
    static let identifier = NSUserInterfaceItemIdentifier("quote-row")

    override func drawSelection(in dirtyRect: NSRect) {}

    override func drawBackground(in dirtyRect: NSRect) {
        if isEmphasized && isSelected {
            NSColor.quaternaryLabelColor.setFill()
            bounds.fill()
        }
        NSColor.separatorColor.withAlphaComponent(0.45).setFill()
        NSRect(x: 10, y: bounds.maxY - 1, width: max(0, bounds.width - 20), height: 1).fill()
    }
}

private final class NameCell: NSTableCellView {
    static let identifier = NSUserInterfaceItemIdentifier("name-cell")
    let symbolField = NSTextField(labelWithString: "")

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        let name = NSTextField(labelWithString: "")
        name.font = .systemFont(ofSize: 13, weight: .semibold)
        name.textColor = .labelColor
        name.lineBreakMode = .byTruncatingTail
        name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textField = name
        symbolField.font = .systemFont(ofSize: 11)
        symbolField.textColor = .secondaryLabelColor
        symbolField.lineBreakMode = .byTruncatingTail
        let stack = NSStackView(views: [name, symbolField])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 1
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -4),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { nil }
}

private final class NumberCell: NSTableCellView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        let label = NSTextField(labelWithString: "")
        label.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        label.alignment = .right
        label.lineBreakMode = .byClipping
        label.maximumNumberOfLines = 1
        label.translatesAutoresizingMaskIntoConstraints = false
        textField = label
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 2),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { nil }
}

private enum BarColumns {
    static let name: CGFloat = 96
    static let spark: CGFloat = 72
    static let price: CGFloat = 64
    static let change: CGFloat = 70
    static let flow: CGFloat = 86
    static var width: CGFloat { name + spark + price + change + flow }
}

private final class SparkCell: NSView {
    static let identifier = NSUserInterfaceItemIdentifier("spark-cell")
    var spark: PortfolioBarSpark? { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        guard bounds.width > 1, bounds.height > 1 else { return }
        let plot = NSRect(x: 3, y: bounds.midY - 12, width: bounds.width - 6, height: 24)
        guard let spark, plot.width > 2 else { drawDash(in: bounds); return }
        let samples = (spark.prices + spark.vwap).compactMap { $0 }
        guard spark.prices.count >= 2, samples.count >= 2, let context = NSGraphicsContext.current?.cgContext else {
            drawDash(in: bounds)
            return
        }
        var low = samples.min() ?? 0
        var high = samples.max() ?? 0
        let spread = (high - low) * 0.08
        let pad = spread == 0 ? (high * 0.005 == 0 ? 1 : high * 0.005) : spread
        low -= pad
        high += pad
        let span = high - low == 0 ? 1 : high - low
        let last = spark.prices.count - 1
        let toX = { (index: Int) -> CGFloat in plot.minX + CGFloat(index) / CGFloat(last) * plot.width }
        let toY = { (value: Double) -> CGFloat in plot.minY + CGFloat((value - low) / span) * plot.height }
        context.saveGState()
        context.clip(to: plot)
        if let prev = spark.prevClose {
            let y = toY(prev)
            context.setStrokeColor(NSColor.tertiaryLabelColor.withAlphaComponent(0.8).cgColor)
            context.setLineWidth(1)
            context.setLineDash(phase: 0, lengths: [2, 2])
            context.move(to: CGPoint(x: plot.minX, y: y))
            context.addLine(to: CGPoint(x: plot.maxX, y: y))
            context.strokePath()
            context.setLineDash(phase: 0, lengths: [])
        }
        stroke(spark.vwap, count: spark.prices.count, toX: toX, toY: toY, color: NSColor(srgbRed: 0.902, green: 0.659, blue: 0.090, alpha: 1), width: 1.15, in: context)
        stroke(spark.prices, count: spark.prices.count, toX: toX, toY: toY, color: NSColor(srgbRed: 0.184, green: 0.435, blue: 0.929, alpha: 1), width: 1.5, in: context)
        context.restoreGState()
    }

    private func stroke(
        _ values: [Double?],
        count: Int,
        toX: (Int) -> CGFloat,
        toY: (Double) -> CGFloat,
        color: NSColor,
        width: CGFloat,
        in context: CGContext
    ) {
        context.setStrokeColor(color.cgColor)
        context.setLineWidth(width)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        var drawing = false
        for index in 0..<count {
            guard index < values.count, let value = values[index] else {
                drawing = false
                continue
            }
            let point = CGPoint(x: toX(index), y: toY(value))
            if drawing { context.addLine(to: point) } else { context.move(to: point) }
            drawing = true
        }
        context.strokePath()
    }

    private func drawDash(in rect: NSRect) {
        let text = "—" as NSString
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11),
            .foregroundColor: NSColor.tertiaryLabelColor,
        ]
        let size = text.size(withAttributes: attributes)
        let box = NSRect(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2, width: size.width, height: size.height)
        text.draw(in: box, withAttributes: attributes)
    }
}

private func quoteColor(_ value: Double?) -> NSColor {
    guard let value, value != 0 else { return .labelColor }
    if value > 0 { return NSColor(srgbRed: 0.835, green: 0.267, blue: 0.267, alpha: 1) }
    return NSColor(srgbRed: 0.153, green: 0.518, blue: 0.467, alpha: 1)
}

private func formatPrice(_ value: Double?) -> String {
    guard let value else { return "—" }
    let digits = abs(value) >= 100 ? 2 : 3
    return String(format: "%.\(digits)f", value)
}

private func formatChange(_ value: Double?) -> String {
    guard let value else { return "—" }
    return String(format: "%+.2f%%", value)
}

private func formatFlow(_ value: Double?) -> String {
    guard let value else { return "—" }
    let absolute = abs(value)
    if absolute >= 100_000_000 { return String(format: "%+.2f亿", value / 100_000_000) }
    if absolute >= 10_000 { return String(format: "%+.2f万", value / 10_000) }
    return String(format: "%+.2f", value)
}
