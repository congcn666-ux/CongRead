/** ASCII-only test document with a known red square and selectable text. */
export function minimalPdf() {
  const stream = '1 0 0 rg 10 10 40 40 re f\n0 g BT /F1 16 Tf 10 70 Td (CongRead PDF) Tj ET\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ]
  return assemblePdf(objects)
}

/** All streams are ASCII (including encoded image data), so string offsets are byte offsets. */
export function assemblePdf(objects: string[], info?: number) {
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, i) => {
    if (/[^\x00-\x7f]/.test(object)) throw new Error('PDF 样本对象需要 ASCII 编码')
    const start = pdf.length
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const start = pdf.length
  const size = objects.length + 1
  pdf += `xref\n0 ${size}\n0000000000 65535 f \n` + offsets.join('')
  const metadata = info ? ` /Info ${info} 0 R` : ''
  return pdf + `trailer\n<< /Root 1 0 R /Size ${size}${metadata} >>\nstartxref\n${start}\n%%EOF\n`
}
