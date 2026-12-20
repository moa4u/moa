# 人格 prompt 资产来源与分发门槛（PROVENANCE）

> 本文件是 data/prompts/ 下所有导入人格资产的单一事实来源清单。
> 依据 `data/characters/moho.md` 自述要求与 2026-12-20 审计（见
> ~/.capy/work/moa-borrow-review/problems.md N4）整理。**分发本仓库或其镜像
> （公开 fork、发布镜像、给第三方完整 clone）之前，必须逐条过下面的门槛。**

## 现状

| 资产 | 来源 | 数量 | 许可 | 分发门槛 |
|---|---|---|---|---|
| `data/prompts/*.txt` 人格库（V6 图片识别 + 13 位虚拟歌手角色） | CarefreeSongs712/vc-character-prompt @ `b932b68` | 14 文件 | **未声明** | 分发前需向来源作者确认（见 data/admin/prompt-source-vc.json） |
| moho 系统提示词（`data/prompts/moho-system.md`） | hvnstd/moho-bot-prompt @ `1725c09` | 1 文件 | **未声明** | 同上（见 data/admin/prompt-source.json） |
| `data/prompts/moho-persona-acceptance.local.md` | 运营者本地笔记 | 1 文件 | 内部 | `.local` 后缀，不进 seed/镜像 |
| 角色 IP | 洛天依、乐正绫、初音未来、墨清弦、心华、摩柯、星尘、海伊、言和、诗岸、赤羽、龙牙 等 | — | 角色 IP 归属各权利方 | 即使 prompt 文本获授权，角色形象/商名仍需另行评估 |

机器可读的原始记录在 `data/admin/prompt-source-vc.json` 与
`data/admin/prompt-source.json`（均标注 not declared / keep imported prompt
local unless permission is confirmed）。

## 分发门槛（逐条打勾后才可分发）

- [ ] 向 CarefreeSongs712 确认 14 个模板 prompt 的再分发许可；
- [ ] 向 hvnstd 确认 moho 系统提示词的再分发许可；
- [ ] 评估 13 位角色 IP 的形象/商名使用范围（哪怕文本获许）；
- [ ] 分发形态若为"代码 MIT + prompt 本地"（seed 只落 operator 自己的卷，
  见 docs/DATA_DIR.md §7），则仅代码入包、`data/prompts/` 整目录排除。

在以上完成前：prompt 资产仅限运营者本地与私有部署使用；对外只提供代码与
空 prompts 目录（Docker 构建的 data-seed 名单见 docs/DEPLOY.md，分发构建前
同样要检查名单内是否含人格库）。
