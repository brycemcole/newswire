import Charts
import SwiftUI

/// The point under the finger while a portfolio chart is held. It lives outside the screen's own state so a drag
/// redraws only the guide line and the numbers that show it, not the chart's marks or the rest of the page.
@Observable final class PerformanceScrub {
    var point: PerformancePoint?
}

/// The hold-to-inspect layer for a portfolio chart: owns the gesture and draws the guide line and dot above the plot.
struct PerformanceScrubOverlay<X: Plottable>: View {
    let proxy: ChartProxy
    let tint: Color
    let scrub: PerformanceScrub
    var enabled = true
    var dotSize: CGFloat = 8
    /// Shown at the latest point while nothing is held.
    var resting: PerformancePoint?
    let x: (PerformancePoint) -> X
    let nearest: (X) -> PerformancePoint?

    var body: some View {
        GeometryReader { geometry in
            let plot = proxy.plotFrame.map { geometry[$0] } ?? geometry.frame(in: .local)
            ZStack(alignment: .topLeading) {
                Rectangle().fill(.clear).contentShape(.rect)
                    .allowsHitTesting(enabled)
                    .gesture(
                        LongPressGesture(minimumDuration: 0.15)
                            .sequenced(before: DragGesture(minimumDistance: 0))
                            .onChanged { value in
                                guard case .second(true, let drag?) = value,
                                      let raw: X = proxy.value(atX: drag.location.x - plot.minX),
                                      let point = nearest(raw), point != scrub.point else { return }
                                scrub.point = point
                            }
                            .onEnded { _ in
                                #if DEBUG
                                if CommandLine.arguments.contains("-chartKeepSelection") { return }
                                #endif
                                scrub.point = nil
                            }
                    )
                if let point = scrub.point, let px = proxy.position(forX: x(point)), let py = proxy.position(forY: point.value) {
                    Rectangle()
                        .fill(.secondary.opacity(0.6))
                        .frame(width: 1, height: plot.height)
                        .position(x: plot.minX + px, y: plot.midY)
                        .allowsHitTesting(false)
                    Circle()
                        .fill(tint)
                        .frame(width: dotSize, height: dotSize)
                        .position(x: plot.minX + px, y: plot.minY + py)
                        .allowsHitTesting(false)
                } else if let resting, let px = proxy.position(forX: x(resting)), let py = proxy.position(forY: resting.value) {
                    Circle()
                        .fill(tint)
                        .frame(width: 6, height: 6)
                        .position(x: plot.minX + px, y: plot.minY + py)
                        .allowsHitTesting(false)
                }
            }
        }
        .sensoryFeedback(.selection, trigger: scrub.point?.id) { _, new in new != nil }
    }
}
