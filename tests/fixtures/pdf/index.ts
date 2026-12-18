import { assemblePdf, minimalPdf } from './minimal'

export function pdfWithMixedActions() {
  return assemblePdf([
    '<< /Type /Catalog /Pages 2 0 R /OpenAction 9 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] /Annots [5 0 R 6 0 R 7 0 R 8 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] >>',
    '<< /Type /Annot /Subtype /Link /Rect [10 60 70 80] /Dest [4 0 R /Fit] >>',
    '<< /Type /Annot /Subtype /Link /Rect [90 60 150 80] /A << /S /URI /URI (https://example.invalid/) >> >>',
    '<< /Type /Annot /Subtype /Link /Rect [10 10 70 30] /A 9 0 R >>',
    '<< /Type /Annot /Subtype /FileAttachment /Rect [90 10 150 30] /FS << /Type /Filespec /F (note.txt) /EF << /F 10 0 R >> >> >>',
    '<< /Type /Action /S /JavaScript /JS (globalThis.congReadPdfMarker = 1;) >>',
    stream('fixture', '/Type /EmbeddedFile'),
  ])
}

export const pdfCases = ['text', 'scan', 'outline', 'embedded', 'rotated', 'large', 'damaged', 'script'] as const
export type PdfCase = typeof pdfCases[number]

function stream(data: string, attributes = '') {
  return `<< /Length ${data.length} ${attributes} >>\nstream\n${data}\nendstream`
}

// Draw a monochrome mock scan with a border and three rows of ink. No text operators.
function scanImage() {
  let hex = ''
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 180; x++) {
      const border = x === 5 || x === 174 || y === 5 || y === 94
      const ink = x >= 20 && x < 160 - Math.floor(y / 25) * 12 && y >= 25 && y % 25 < 5
      hex += border || ink ? '00' : 'FF'
    }
  }
  return stream(hex + '>', '/Type /XObject /Subtype /Image /Width 180 /Height 100 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode')
}

/** Generated locally with original shapes, labels and glyphs. No external fonts or sample files. */
export function pdfFixture(kind: PdfCase): string {
  if (kind === 'text') return minimalPdf()
  if (kind === 'damaged') return minimalPdf().split('2 0 obj')[0] + '2 0 obj\n<< /Type /Pages /Kids ['
  const count = kind === 'large' ? 1000 : kind === 'outline' ? 3 : 1
  // Reserve catalog and page tree; page/content pairs follow in consecutive slots.
  const objects = ['', '']
  const add = (object: string) => objects.push(object)
  const pages: string[] = []
  const resource = 3 + 2 * count
  for (let i = 1; i <= count; i++) {
    const rotation = kind === 'rotated' ? ' /Rotate 90' : ''
    const resources = kind === 'scan' ? `/XObject << /Scan ${resource} 0 R >>` : `/Font << /F1 ${resource} 0 R >>`
    const content = kind === 'scan' ? 'q 180 0 0 100 0 0 cm /Scan Do Q'
      : kind === 'embedded' ? 'BT /F1 60 Tf 20 20 Td (C) Tj ET'
      : `BT /F1 14 Tf 12 50 Td (Page ${i}) Tj ET`
    const id = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100]${rotation} /Resources << ${resources} >> /Contents ${objects.length + 2} 0 R >>`)
    add(stream(content))
    pages.push(`${id} 0 R`)
  }
  if (kind === 'scan') add(scanImage())
  else if (kind === 'embedded') {
    // A self-contained Type 3 font. Its only glyph is a block letter C.
    add(`<< /Type /Font /Subtype /Type3 /Name /F1 /FontBBox [0 0 600 800] /FontMatrix [0.001 0 0 0.001 0 0]
      /Encoding << /Type /Encoding /Differences [67 /C] >> /FirstChar 67 /LastChar 67 /Widths [700]
      /Resources << >> /CharProcs << /C ${resource + 1} 0 R >> >>`)
    add(stream('700 0 d0 0 0 1 rg 0 0 100 800 re 100 0 500 100 re 100 700 500 100 re f'))
  } else add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  let catalog = ''
  if (kind === 'outline') {
    const root = objects.length + 1
    catalog = `/Outlines ${root} 0 R`
    add(`<< /Type /Outlines /First ${root + 1} 0 R /Last ${root + 3} 0 R /Count 3 >>`)
    add(`<< /Title (Harbor) /Parent ${root} 0 R /Dest [${pages[0]} /Fit] /Next ${root + 3} 0 R /First ${root + 2} 0 R /Last ${root + 2} 0 R /Count 1 >>`)
    add(`<< /Title (Pier) /Parent ${root + 1} 0 R /Dest [${pages[1]} /Fit] >>`)
    add(`<< /Title (Return) /Parent ${root} 0 R /Prev ${root + 1} 0 R /Dest [${pages[2]} /Fit] >>`)
  }
  if (kind === 'script') {
    const action = add('<< /Type /Action /S /JavaScript /JS (globalThis.congReadPdfMarker = 1;) >>')
    catalog = `/OpenAction ${action} 0 R`
  }
  const info = add(`<< /Title (CongRead ${kind}) /Author (CongRead Fixtures) >>`)
  objects[0] = `<< /Type /Catalog /Pages 2 0 R ${catalog} >>`
  objects[1] = `<< /Type /Pages /Count ${count} /Kids [${pages.join(' ')}] >>`
  return assemblePdf(objects, info)
}
