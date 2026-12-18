import SwiftUI

/// The stock page's range control: a glass capsule whose selection slides between options.
struct GlassSegmentedPicker<Option: Hashable>: View {
    let options: [Option]
    @Binding var selection: Option
    let title: (Option) -> String
    var accessibilityTitle: ((Option) -> String)?
    @Namespace private var namespace
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GlassEffectContainer {
            HStack(spacing: 0) {
                ForEach(options, id: \.self) { option in
                    let selected = selection == option
                    Button {
                        withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .spring(duration: 0.32, bounce: 0.18)) { selection = option }
                    } label: {
                        Text(title(option))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(selected ? Color.primary : Color.secondary)
                            .frame(maxWidth: .infinity, minHeight: 32)
                            .background {
                                if selected {
                                    Capsule().fill(.fill.secondary)
                                        .matchedGeometryEffect(id: "selection", in: namespace)
                                }
                            }
                            .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(accessibilityTitle?(option) ?? title(option))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(3)
            .glassEffect(.regular.interactive(), in: .capsule)
        }
        .sensoryFeedback(.selection, trigger: selection)
    }
}
