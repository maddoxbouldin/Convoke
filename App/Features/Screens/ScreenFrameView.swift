import SwiftUI
import UIKit

struct ScreenFrameView: UIViewRepresentable {
    let image: CGImage

    func makeUIView(context: Context) -> ScreenFrameScrollView {
        ScreenFrameScrollView(frame: .zero)
    }

    func updateUIView(_ view: ScreenFrameScrollView, context: Context) {
        view.display(image)
    }
}

final class ScreenFrameScrollView: UIScrollView, UIScrollViewDelegate {
    private let picture = UIImageView()
    private var viewport = CGSize.zero
    private var fittedSize = CGSize.zero

    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        backgroundColor = .black
        minimumZoomScale = 1
        maximumZoomScale = 4
        contentInsetAdjustmentBehavior = .never
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        clipsToBounds = true
        picture.contentMode = .scaleAspectFit
        picture.isAccessibilityElement = false
        addSubview(picture)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func display(_ frame: CGImage) {
        guard picture.image?.cgImage !== frame else { return }
        picture.image = UIImage(cgImage: frame)
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let image = picture.image, bounds.width > 0, bounds.height > 0 else { return }
        let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        if viewport != bounds.size || fittedSize != size {
            viewport = bounds.size
            fittedSize = size
            setZoomScale(1, animated: false)
            picture.frame = CGRect(origin: .zero, size: size)
            contentSize = size
            contentOffset = .zero
        }
        centerPicture()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

    func scrollViewDidZoom(_ scrollView: UIScrollView) { centerPicture() }

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        centerPicture()
    }

    private func centerPicture() {
        let center = CGPoint(x: max(bounds.width, contentSize.width) / 2,
                             y: max(bounds.height, contentSize.height) / 2)
        if picture.center != center { picture.center = center }
    }
}
