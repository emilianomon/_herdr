import AppKit

let args = CommandLine.arguments
func fail(_ text: String) -> Never {
  FileHandle.standardError.write("\(text)\n".data(using: .utf8)!)
  exit(1)
}

guard args.count == 4 else { fail("usage: notify-icon.swift <herdr icon> <crown svg> <out png>") }
guard let herdr = NSImage(contentsOfFile: args[1]) else { fail("cannot read \(args[1])") }
guard let crown = NSImage(contentsOfFile: args[2]) else { fail("cannot read \(args[2])") }

let size: CGFloat = 1024
guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size), bitsPerSample: 8,
                                 samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                 colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { fail("no bitmap") }
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSGraphicsContext.current?.imageInterpolation = .high

herdr.draw(in: NSRect(x: 0, y: 0, width: size, height: size), from: .zero, operation: .sourceOver, fraction: 1)

let d: CGFloat = 400
let plate = NSRect(x: 904 - d, y: 120, width: d, height: d)
let ring: CGFloat = 22
NSColor(srgbRed: 0.949, green: 0.937, blue: 0.910, alpha: 1).setFill()
NSBezierPath(ovalIn: plate.insetBy(dx: -ring, dy: -ring)).fill()
NSColor(srgbRed: 0.169, green: 0.169, blue: 0.169, alpha: 1).setFill()
NSBezierPath(ovalIn: plate).fill()

let c = d * 0.6
let gold = NSImage(size: NSSize(width: c, height: c))
gold.lockFocus()
crown.draw(in: NSRect(x: 0, y: 0, width: c, height: c), from: .zero, operation: .sourceOver, fraction: 1)
NSColor(srgbRed: 0.910, green: 0.702, blue: 0.294, alpha: 1).setFill()
NSRect(x: 0, y: 0, width: c, height: c).fill(using: .sourceAtop)
gold.unlockFocus()
gold.draw(in: NSRect(x: plate.midX - c / 2, y: plate.midY - c / 2 + d * 0.02, width: c, height: c),
          from: .zero, operation: .sourceOver, fraction: 1)

NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { fail("cannot encode png") }
do { try png.write(to: URL(fileURLWithPath: args[3])) } catch { fail("cannot write \(args[3])") }
