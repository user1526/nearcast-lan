import CoreGraphics
import CoreImage
import Foundation
import ImageIO

/// This path never asks for screen recording. The preview and the network
/// both use the very same JPEG rendered from only the selected page.
final class Slides {
    private let pdf: CGPDFDocument?
    private let picture: CGImage?
    private let encoder = FrameEncoder()

    var pageCount: Int { pdf?.numberOfPages ?? 1 }

    init(url: URL) throws {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let limit = 64 * 1024 * 1024
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let bytes = try handle.read(upToCount: limit + 1), !bytes.isEmpty, bytes.count <= limit else {
            throw CastError.document
        }
        if bytes.starts(with: "%PDF-".utf8) {
            guard let provider = CGDataProvider(data: bytes as CFData),
                  let source = CGPDFDocument(provider), !source.isEncrypted, source.numberOfPages > 0
            else { throw CastError.document }
            pdf = source
            picture = nil
        } else {
            let options = [
                kCGImageSourceThumbnailMaxPixelSize: 1280,
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
            ] as CFDictionary
            guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options)
            else { throw CastError.document }
            picture = image
            pdf = nil
        }
    }

    func render(page index: Int) throws -> Data {
        guard (1...pageCount).contains(index) else { throw CastError.document }
        if let picture { return try encoder.encode(CIImage(cgImage: picture)) }
        guard let page = pdf?.page(at: index) else { throw CastError.document }
        let box = page.getBoxRect(.cropBox)
        var size = box.size
        if page.rotationAngle % 180 != 0 { size = CGSize(width: size.height, height: size.width) }
        guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else {
            throw CastError.document
        }
        let factor = min(1280 / max(size.width, size.height), 720 / min(size.width, size.height))
        let output = try FrameEncoder.fit(CGSize(width: size.width * factor, height: size.height * factor))
        let bounds = CGRect(origin: .zero, size: output)
        guard let context = CGContext(data: nil, width: Int(output.width), height: Int(output.height),
                                      bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { throw CastError.document }
        context.setFillColor(CGColor(gray: 1, alpha: 1))
        context.fill(bounds)
        context.concatenate(page.getDrawingTransform(.cropBox, rect: bounds, rotate: 0, preserveAspectRatio: true))
        context.clip(to: box)
        context.drawPDFPage(page)
        guard let image = context.makeImage() else { throw CastError.document }
        return try encoder.encode(CIImage(cgImage: image))
    }
}
