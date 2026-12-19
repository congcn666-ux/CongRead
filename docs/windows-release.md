# CongRead Windows x64 稳定发布

## 构建边界

稳定版采用 Electron Forge、Squirrel.Windows 和 Windows Authenticode。普通开发、测试、未配置发布通道的打包不带生产更新策略。`npm run build` 固定注入空策略。发布配置由 [windows-release.ts](../scripts/windows-release.ts) 校验，只有 Forge 主进程构建能读取公开策略。渲染进程、书籍、设置、命令行和安装后的环境变量均不得指定或覆盖更新源。

| 受保护的构建变量 | 约束 |
| --- | --- |
| `CONGREAD_RELEASE_CHANNEL` | 普通构建不设置。发布仅接受 `stable`，版本从 1.0.0 起，三段十进制，每段不超过 65535，禁止前导零、预发布和构建后缀。 |
| `CONGREAD_UPDATE_ORIGIN` | 运维审核的专用 HTTPS 域名，小写，无路径、凭据、参数或显式端口。发布前核实域名所有权、证书链、到期提醒和只读访问。 |
| `CONGREAD_SIGNER_SHA1` | Windows 当前用户证书存储区中的 40 位证书选择器，只用于 SignTool 选证。 |
| `CONGREAD_SIGNER_SHA256` | 同一张代码签名证书 DER 内容的 64 位 SHA-256 指纹。单独从经审核的公开证书核对，随主进程构建固定。 |

## 签名和密钥管理

1. 使用隔离的 Windows x64 发布机、受保护标签和需审批的发布作业。私钥由硬件安全模块或令牌非导出保管，通过 Windows 证书提供程序授权专用签名账户，构建者和发布审批者分离。普通 PR、开发机和测试作业均无签名权限。
2. 禁止将私钥、PFX、口令、令牌、签名服务凭据放进仓库、构建日志、命令行、安装包或缓存。禁用通用证书文件、密码和额外签名参数注入。提交前运行 `npm run test:gitignore` 并检查暂存文件，忽略规则不能保护已跟踪的秘密。
3. 在干净检出中核对标签和 package.json 版本、锁文件与目标架构，使用项目支持的 Node.js 和受信任的 Windows 签名工具，运行 `npm ci`、`npm run verify`。仅在发布作业注入表中参数并执行 `npm run make -- --platform=win32 --arch=x64`。禁止复用旧打包目录或跳过打包阶段。
4. 应用与安装器使用相同选择器、SHA-256 文件摘要和 RFC 3161 SHA-256 时间戳。Forge 在打包和制包结束时分别检查 CongRead.exe 和唯一的稳定安装器，要求 Windows 信任、嵌入式签名、时间戳和证书指纹匹配。失败即终止，禁止上传残留产物。发布前在隔离机上复核安装后的应用签名。
5. 记录版本、提交号、安装器大小与 SHA-256、签名证书指纹、时间戳和审批记录。换证前应先用旧证书发布经审核的过渡版本，使客户端能信任新指纹。当前单指纹策略不会自动接受新证书。密钥失陷时停发、撤销权限和证书、隔离发布源、审计历史包并通过独立可信渠道提供恢复安装器。

签名参数和检查接口参见 [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool) 和 [Get-AuthenticodeSignature](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/get-authenticodesignature?view=powershell-5.1)。

## 更新源和回滚

固定目录为构建域名下的 `/congread/stable/win32/x64/`。先上传不可变的 `CongRead-<版本>-win32-x64-Setup.exe`，复核大小、摘要、签名和下载可用性，再原子替换 `latest.json`。清单提供稳定版本、纯文本更新摘要、字节数、SHA-256 和签名身份。客户端下载路径由版本构造，拒绝重定向、跨源、降级和任意文件名。ZIP、RELEASES 和 nupkg 不作为该更新流程的安装入口。

检查只请求公开清单，不上传书库、路径或设备标识。尊重检查开关，下载和安装分两次确认。安装前保存进度和快照，保留当前可运行版本。新版本健康检查失败时恢复旧版和快照，服务端撤回问题清单并发布更高版本修复，禁止静默降级。

客户端契约在 [updates](../src/shared/updates/contract.ts)。设置只包含启动后检查开关，默认开启。检查结果区分禁用、已最新、有更新和失败；有更新必须高于当前版本，并带纯文本摘要和安装包字节数。摘要拒绝不可见格式符。检查失败不使用取消或下载中断。未知总大小时已接收字节必须为 0。下载阶段覆盖待确认、下载中、待安装、安装中、失败和取消。稳定错误码为离线、清单拒绝、签名拒绝、安装包拒绝、下载中断、迁移失败、健康检查失败和取消。有更新后先进入待下载确认，取消则不读取安装包。确认后才按版本构造 HTTPS 地址下载，拒绝重定向和跨源；摘要或签名不符时删除临时包。共享发布对象仍只包含版本、摘要和字节数，包摘要和签名身份留在主进程。

## 主进程更新源隔离

主进程在首屏加载完成后再调度启动检查，不阻塞开窗。检查得到可用更新后推送待确认提示。取消不访问安装包；确认后才下载并校验，失败时删除临时包。启动检查开关关闭时不解析更新源；用户主动检查仍会解析。检查调用 `resolveAppUpdateSource`。未打包、开发服务器、开发环境、Vitest 和 Electron 桌面测试均不启用真实源。仅在 Windows x64 稳定版的 `app-<版本>/CongRead.exe` 安装目录和上级 `Update.exe` 文件存在、应用验签通过、构建策略有效时才返回固定 HTTPS 目录。安装布局用于排除便携包，发布身份以应用签名和构建指纹为准。

模拟数据只能由主进程代码显式注入。选择器复制清单字符串和安装包字节，不使用传入的 URL、文件路径或请求函数。模拟流程没有生产回退。无配置、缺文件或验签失败时保持禁用，不能影响阅读。选择源本身不请求更新清单。

## 验证范围

运行 `npx vitest run tests/unit/windows-release.test.ts tests/unit/update-source.test.ts`。Windows 正向检查使用本机带可信时间戳签名的官方 Node.js 可执行文件，另测错误指纹与未签名文件。测试域名仅用于配置解析。正式签名、生产 HTTPS 源、安装及回滚须在具备发布条件后另行验收。
