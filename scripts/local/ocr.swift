// Reads the text in an image or PDF on this Mac with Apple's Vision framework.
// No network and no AI service. Prints one line per row of text, with the
// pieces on the same row joined by " | ", so table screenshots keep their rows.
import Foundation
import Vision
import PDFKit
import AppKit

func images(_ path: String) -> [CGImage] {
  let url = URL(fileURLWithPath: path)
  if path.lowercased().hasSuffix(".pdf"), let doc = PDFDocument(url: url) {
    var out: [CGImage] = []
    for i in 0..<doc.pageCount {
      guard let page = doc.page(at: i) else { continue }
      let b = page.bounds(for: .mediaBox); let scale: CGFloat = 2.5
      let img = NSImage(size: NSSize(width: b.width * scale, height: b.height * scale))
      img.lockFocus(); NSColor.white.set(); NSRect(x: 0, y: 0, width: b.width * scale, height: b.height * scale).fill()
      let ctx = NSGraphicsContext.current!.cgContext; ctx.scaleBy(x: scale, y: scale); page.draw(with: .mediaBox, to: ctx); img.unlockFocus()
      var r = NSRect(origin: .zero, size: img.size)
      if let cg = img.cgImage(forProposedRect: &r, context: nil, hints: nil) { out.append(cg) }
    }
    return out
  }
  guard let img = NSImage(contentsOf: url) else { return [] }
  var r = NSRect(origin: .zero, size: img.size)
  return img.cgImage(forProposedRect: &r, context: nil, hints: nil).map { [$0] } ?? []
}

for cg in images(CommandLine.arguments[1]) {
  // The accurate pass, then a fast pass that only adds what the first one
  // missed (it skips lone digits, such as a period number in a table).
  func read(_ level: VNRequestTextRecognitionLevel) -> [(CGRect, String)] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = level
    req.recognitionLanguages = ["en-US", "es-ES"]
    req.usesLanguageCorrection = false
    req.minimumTextHeight = 0
    try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
    return (req.results ?? []).compactMap { o in o.topCandidates(1).first.map { (o.boundingBox, $0.string) } }
  }
  var obs = read(.accurate)
  for extra in read(.fast) where !obs.contains(where: { $0.0.intersects(extra.0) }) { obs.append(extra) }
  // Group pieces into rows by their vertical middle, then left to right.
  var rows: [(y: CGFloat, items: [(CGFloat, String)])] = []
  for (box, text) in obs.sorted(by: { $0.0.midY > $1.0.midY }) {
    if let i = rows.firstIndex(where: { abs($0.y - box.midY) < box.height * 0.6 }) {
      rows[i].items.append((box.minX, text))
    } else {
      rows.append((box.midY, [(box.minX, text)]))
    }
  }
  for row in rows {
    print(row.items.sorted { $0.0 < $1.0 }.map { $0.1 }.joined(separator: " | "))
  }
  print("=== page ===")
}
