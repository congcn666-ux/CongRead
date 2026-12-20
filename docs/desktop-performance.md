# Windows 桌面性能基线

2026-12-20 在 Windows x64 10.0.26300、Ryzen 9 7845HX、32 GB 内存上测量。CongRead 0.5.0，应用代码 df06a35，Electron 44.1.1，未签名的 Forge x64 ASAR 包。安装包 156,736,000 字节，ZIP 161,042,782 字节，app.asar 9,631,940 字节。

## 启动和开书

先运行一次 `npm run make`，再用 PowerShell 指定本次打包的程序。输出位置不同时调整二进制路径。

```powershell
$env:CONGREAD_E2E_BINARY = (Resolve-Path 'out/CongRead-win32-x64/CongRead.exe').Path
try {
  npx --no-install playwright test startup-performance.spec.ts --repeat-each=3
} finally {
  Remove-Item Env:CONGREAD_E2E_BINARY
}
```

每轮在独立临时配置启动，导入 16,000 段合成 TXT，开书两次，然后退出并用同一配置重启，再开书两次。样书共 1,140,960 字节，SHA-256 为 `d4020f971a98abc947f8c62749fd3288948e4e031cfc2806a6b0df36e2592ac2`。

| 毫秒 | 第一轮 | 第二轮 | 第三轮 | 中位数 |
| --- | ---: | ---: | ---: | ---: |
| 空配置启动至选择电子书可见 | 963 | 936 | 936 | 936 |
| 导入后首次打开 | 153 | 152 | 106 | 152 |
| 回书架再开 | 51 | 107 | 116 | 107 |
| 已有书库重启至样书可见 | 932 | 933 | 954 | 933 |
| 重启后首次打开 | 88 | 85 | 86 | 86 |
| 重启后回书架再开 | 47 | 45 | 48 | 47 |

冷暖按应用配置与进程区分，未清空系统文件缓存。启动计时包含自动化连接和窗口保护。开书从按 Enter 前计时至首段可见并经过两次动画帧回调，另断言首段位于视口内。导入后的索引可能仍在运行。以上样本用于后续同机比较，不能单独推断优化收益。
