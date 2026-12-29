
## v0.1
 - 本项目因作者需求转移到codex平台实现
 - 实现codex下的三省状态机
 - 引入安装程序
 - 修复了中书省UI异常

## v0.2
 - 门下省错误不再局限于3个
 - 新增进入阶段提示总agent
 - 修复中书省结束后无心跳
 - 修复尚书省卡片显示异常

## v0.3
 - 改变绿地仓库落地结构
 - 支持已有项目
 - 改变留档方式为和git提交戳严格对齐

## v0.4
 - 包装了skill层，调用更方便
-

## v0.6.1
- 尚书施工改为后台作业：`court_run_shangshu` 立即返回 `job_id`，新增 `court_poll_shangshu` 独立轮询进度、失败与最终验收报告
- 取消尚书 worker 默认 10 分钟硬超时；可用 `SANSHENG_STAGE_TIMEOUT_MS` 显式启用总时长保护
- 同一项目重复启动复用活动作业；作业失败落账为 `shangshu_failed`，不再以裸 MCP 错误停留在 `shangshu_impl`
- 最终验收留档收敛为仅归档 sansheng-coding 运行时独有记录；仓库文件由 Git 追踪不再复制全仓库，归档成功后删除 `.sansheng` 中已归档记录与临时工作副本
- 最终验收留档收敛为仅归档 sansheng-coding 运行时独有记录；仓库文件由 Git 追踪不再复制全仓库，归档成功后删除 `.sansheng` 中已归档记录与临时工作副本
