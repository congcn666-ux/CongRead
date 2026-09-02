$ErrorActionPreference = 'Stop'

$repositoryRoot = Split-Path -Parent $PSScriptRoot
$technicalDesignPath = Join-Path $repositoryRoot 'docs\TECHNICAL_DESIGN.md'
$productDesignPath = Join-Path $repositoryRoot 'PRODUCT_DESIGN.md'

if (-not (Test-Path -LiteralPath $technicalDesignPath -PathType Leaf)) {
    throw '缺少 docs/TECHNICAL_DESIGN.md'
}

if (-not (Test-Path -LiteralPath $productDesignPath -PathType Leaf)) {
    throw '缺少 PRODUCT_DESIGN.md'
}

$content = Get-Content -LiteralPath $technicalDesignPath -Raw -Encoding UTF8
$requiredSections = @(
    '# CongRead MVP 技术方案',
    '## 2. 技术选型结论',
    '## 3. 总体架构',
    '## 5. 文件导入与文本处理',
    '## 8. 阅读进度方案',
    '## 11. 测试与质量保障',
    '## 15. 方案决策摘要'
)

foreach ($section in $requiredSections) {
    if (-not $content.Contains($section)) {
        throw "技术方案缺少必要章节：$section"
    }
}

$relativeLinks = [regex]::Matches($content, '\[[^\]]+\]\((?!https?://|#)([^)]+)\)')
foreach ($match in $relativeLinks) {
    $target = $match.Groups[1].Value.Split('#')[0]
    if ([string]::IsNullOrWhiteSpace($target)) {
        continue
    }

    $resolvedPath = Join-Path (Split-Path -Parent $technicalDesignPath) $target
    if (-not (Test-Path -LiteralPath $resolvedPath)) {
        throw "技术方案包含无效的相对链接：$target"
    }
}

Write-Host '文档测试通过。'
