import SwiftUI

/// The pairing illustration uses the same colors and mark as a live workspace.
struct DeviceIllustration: View {
    var body: some View {
        GeometryReader { proxy in
            let unit = min(proxy.size.width / 320, proxy.size.height / 195)
            ZStack {
                RadialGradient(colors: [ConvokeStyle.accent.opacity(0.17), .clear],
                               center: .center, startRadius: 8, endRadius: 140)
                ForEach(0..<18, id: \.self) { i in
                    Circle().fill(ConvokeStyle.accent.opacity(i % 3 == 0 ? 0.4 : 0.22))
                        .frame(width: i % 3 == 0 ? 4 : 2)
                        .position(x: CGFloat((i * 47 + 16) % 312), y: CGFloat((i * 73 + 13) % 178))
                }
                VStack(spacing: 0) {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 8) {
                            ConvokeMark(size: 16).foregroundStyle(.white)
                            ForEach([34, 25, 30, 19], id: \.self) { width in
                                Capsule().fill(.white.opacity(0.2)).frame(width: CGFloat(width), height: 3)
                            }
                            Spacer()
                        }
                        .padding(9).frame(width: 54).background(Color(white: 0.06).opacity(0.45))
                        VStack(spacing: 10) {
                            ConvokeMark(size: 48).foregroundStyle(.white)
                            HStack {
                                Image(systemName: "plus")
                                Spacer()
                                Image(systemName: "arrow.up.circle.fill")
                            }
                            .font(.system(size: 12)).foregroundStyle(.white)
                            .padding(.horizontal, 8).frame(height: 24)
                            .background(.white.opacity(0.13), in: Capsule())
                        }.padding(.trailing, 16)
                    }
                    .frame(width: 210, height: 124)
                    .background(Color(red: 0.11, green: 0.13, blue: 0.18))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).stroke(.gray.opacity(0.6), lineWidth: 3) }
                    Capsule().fill(.gray.gradient).frame(width: 236, height: 7)
                }
                .offset(x: -16)
                VStack(spacing: 8) {
                    Capsule().fill(.black).frame(width: 19, height: 5)
                    Spacer()
                    Image(systemName: "checkmark").font(.system(size: 15, weight: .bold))
                        .frame(width: 30, height: 30).background(Color(red: 0.53, green: 0.80, blue: 0.68), in: Circle())
                        .foregroundStyle(.black)
                    Spacer()
                    Capsule().fill(.white.opacity(0.7)).frame(width: 18, height: 2)
                }
                .padding(.vertical, 6).frame(width: 57, height: 111)
                .background(Color(red: 0.15, green: 0.18, blue: 0.23), in: RoundedRectangle(cornerRadius: 14))
                .overlay { RoundedRectangle(cornerRadius: 14).stroke(.gray, lineWidth: 2) }
                .shadow(color: .black.opacity(0.22), radius: 9, x: -4, y: 4)
                .rotationEffect(.degrees(7)).offset(x: 104, y: 20)
            }
            .frame(width: 320, height: 195)
            .scaleEffect(unit)
            .position(x: proxy.size.width / 2, y: proxy.size.height / 2)
        }
        .accessibilityHidden(true)
    }
}
