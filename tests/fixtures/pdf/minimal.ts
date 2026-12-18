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
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, i) => {
    const start = pdf.length
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const start = pdf.length
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('')
  return pdf + `trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${start}\n%%EOF\n`
}
