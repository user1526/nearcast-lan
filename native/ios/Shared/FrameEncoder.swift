import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Keep only a small color-managed output. Neither the source image nor its
/// metadata is passed to the JPEG writer.
final class FrameEncoder {
    private let ci = CIContext(options: [.cacheIntermediates: false, .workingFormat: CIFormat.RGBA8])
    private let rgb = CGColorSpace(name: CGColorSpace.sRGB)!

    static func fit(_ size: CGSize) throws -> CGSize {
        guard size.width.isFinite, size.height.isFinite,
              size.width >= 1, size.height >= 1 else { throw CastError.frame }
        let factor = min(1, 1280 / max(size.width, size.height), 720 / min(size.width, size.height))
        return CGSize(width: max(1, floor(size.width * factor)), height: max(1, floor(size.height * factor)))
    }

    func encode(_ source: CIImage, orientation: Int32 = 1, privacy: Privacy = .full) throws -> Data {
        guard privacy.valid, (1...8).contains(orientation) else { throw CastError.frame }
        let oriented = source.oriented(forExifOrientation: orientation)
        let extent = oriented.extent
        guard !extent.isInfinite, !extent.isEmpty else { throw CastError.frame }
        let width = extent.width
        let height = extent.height
        var image = oriented.transformed(by: CGAffineTransform(translationX: -extent.minX, y: -extent.minY))
        let black = CIImage(color: .black)
        // Core Image coordinates start at the lower left. Apply masks to the
        // upright source first, then crop *inwards* to whole source pixels.
        if privacy.hideTop {
            let h = ceil(height * 0.10)
            image = black.cropped(to: CGRect(x: 0, y: height - h, width: width, height: h)).composited(over: image)
        }
        if privacy.hideBottom {
            let h = ceil(height * 0.07)
            image = black.cropped(to: CGRect(x: 0, y: 0, width: width, height: h)).composited(over: image)
        }
        let x = ceil(width * CGFloat(privacy.left) / 100)
        let y = ceil(height * CGFloat(privacy.bottom) / 100)
        let region = CGRect(x: x, y: y,
                            width: width - x - ceil(width * CGFloat(privacy.right) / 100),
                            height: height - y - ceil(height * CGFloat(privacy.top) / 100))
        let size = try Self.fit(region.size)
        let output = CGRect(origin: .zero, size: size)
        let scaled = image.cropped(to: region)
            .transformed(by: CGAffineTransform(translationX: -x, y: -y))
            .clampedToExtent()
            .transformed(by: CGAffineTransform(scaleX: size.width / region.width, y: size.height / region.height))
            .cropped(to: output)
            .composited(over: black.cropped(to: output))
        guard let pixels = ci.createCGImage(scaled, from: output, format: .RGBA8, colorSpace: rgb) else {
            throw CastError.frame
        }
        for quality in [0.82, 0.60, 0.40, 0.22] {
            let buffer = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(buffer, UTType.jpeg.identifier as CFString, 1, nil)
            else { throw CastError.frame }
            CGImageDestinationAddImage(destination, pixels, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw CastError.frame }
            if buffer.length <= 512 * 1024 { return buffer as Data }
        }
        throw CastError.frame
    }
}
