# PDF 测试样本

通过 `pdfFixture(kind)` 生成 ASCII 字符串，用 `new TextEncoder().encode(source)` 转为字节或直接用 UTF-8 写入临时目录。所有内容均由本项目代码构造，不读取真实书籍、系统字体或远程资源。无需提交生成的 PDF 文件。

| 样本 | 可核对的特征 |
| --- | --- |
| text | 单页 180 × 100，文字 CongRead PDF，左下角红色方块 |
| scan | 灰度图像模拟扫描件，边框和三行黑色墨迹，文字层为空 |
| outline | 两个顶层目录项和一个子项，Harbor、Pier、Return 分别指向第 1、2、3 页，含标题和作者 |
| embedded | 自绘 Type 3 字体，字形程序内嵌于 CharProcs，蓝色 C 可提取为文本 |
| rotated | 90 度旋转，按原比例显示时宽 100、高 180 |
| large | 1,000 页，每页有唯一的英文页码标签，适合检查随机访问和缓存淘汰 |
| damaged | 保留 PDF 文件头，在页面树中截断，预期解析失败 |
| script | OpenAction 含仅设置测试标记的 JavaScript，测试只读取动作数据，检查页面全局标记未出现 |

运行 `npm.cmd run test:e2e -- tests/e2e/pdf-engine.spec.ts` 验证。大页数样本侧重页数和随机访问，不能替代高分辨率图像内存测试。嵌入字形样本不覆盖外部字体、CMap 或复杂文字排版。
