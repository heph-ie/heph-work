import {
  FileClock,
  GitPullRequest,
  HeartPulse,
  type LucideIcon,
  PackageCheck,
  Sunrise,
  TestTubeDiagonal,
} from "lucide-react"
import type { Translate } from "./view.js"

export interface AutomationTemplate {
  name: string
  description: string
  prompt: string
  cronExpr: string
  schedule: string
  icon: LucideIcon
}

export function templates(t: Translate): AutomationTemplate[] {
  return [
    {
      name: t("Daily Change Digest", "每日变更摘要"),
      description: t(
        "Catch up on commits and flag risky changes.",
        "梳理近期提交，标出高风险变更。",
      ),
      prompt: t(
        "Summarize commits since the previous weekday at 09:00. Group changes by feature, cite commit hashes and call out migrations, regressions or follow-up work. If nothing changed, say so.",
        "总结上一个工作日 09:00 以来的提交。按功能分组，附上提交哈希，指出迁移、回归风险和待跟进事项。若无变更，请直接说明。",
      ),
      cronExpr: "0 9 * * 1-5",
      schedule: t("Weekdays 9:00", "工作日 9:00"),
      icon: FileClock,
    },
    {
      name: t("Flaky Test Sweep", "不稳定测试排查"),
      description: t(
        "Find intermittent failures in recent CI runs.",
        "从近期 CI 记录中查找间歇性失败。",
      ),
      prompt: t(
        "Review the past week of CI logs for tests that both passed and failed on the same revision. List the test names, run links, likely causes and a focused reproduction command for each. Separate confirmed flakes from suspected ones.",
        "检查过去一周的 CI 日志，查找在同一版本上既成功又失败的测试。列出测试名、运行链接、可能原因和单项复现命令。区分已确认和疑似的不稳定测试。",
      ),
      cronExpr: "0 8 * * 1",
      schedule: t("Mondays 8:00", "每周一 8:00"),
      icon: TestTubeDiagonal,
    },
    {
      name: t("Dependency Health Check", "依赖健康检查"),
      description: t(
        "Prioritize security fixes and outdated packages.",
        "按优先级整理安全修复和过时依赖。",
      ),
      prompt: t(
        "Inspect dependency manifests and lockfiles. Report known advisories and outdated direct dependencies, ranked by risk. Include current and recommended versions, breaking changes and verification steps. Leave files unchanged.",
        "检查依赖清单和锁文件。按风险排序，列出已知安全公告和过时的直接依赖。注明当前与建议版本、破坏性变更和验证步骤。不要修改文件。",
      ),
      cronExpr: "0 10 * * 1",
      schedule: t("Mondays 10:00", "每周一 10:00"),
      icon: PackageCheck,
    },
    {
      name: t("PR & Code Review Triage", "PR 与代码审查分流"),
      description: t(
        "Surface blocked PRs and pending reviews.",
        "找出受阻的 PR 和待处理的审查。",
      ),
      prompt: t(
        "Review open pull requests. Group them by failing checks, unanswered review comments and readiness for review. Link each PR and recommend one next step. Do not post comments, approve or merge.",
        "检查开放的 PR，按检查失败、审查意见未回复和可开始审查分组。为每个 PR 附上链接并建议下一步。不要发布评论、批准或合并。",
      ),
      cronExpr: "0 */4 * * 1-5",
      schedule: t("Every 4 hours on weekdays", "工作日每 4 小时"),
      icon: GitPullRequest,
    },
    {
      name: t("Morning Brief", "晨报汇总"),
      description: t(
        "Review overnight changes and today's priorities.",
        "汇总夜间变更和今日重点。",
      ),
      prompt: t(
        "Review recent changes and open tasks in this project. Summarize overnight progress, blockers and up to three priorities for today. Cite sources and leave tasks and files unchanged.",
        "查看本项目近期变更和待办事项。总结夜间进展、阻碍和今天最重要的三项以内的工作。注明依据，不修改任务或文件。",
      ),
      cronExpr: "30 8 * * 1-5",
      schedule: t("Weekdays 8:30", "工作日 8:30"),
      icon: Sunrise,
    },
    {
      name: t("Weekly Project Health", "每周项目体检"),
      description: t(
        "Spot recurring failures and stalled work.",
        "找出反复出现的故障和停滞的工作。",
      ),
      prompt: t(
        "Review this project's past week of tasks and checks. Identify recurring failures and stalled work, cite evidence and recommend one next step per issue. Leave tasks and files unchanged.",
        "回顾本项目过去一周的任务和检查结果。列出反复出现的故障和停滞的工作，附上依据，并为每个问题建议一个后续行动。不修改任务或文件。",
      ),
      cronExpr: "0 16 * * 5",
      schedule: t("Fridays 16:00", "每周五 16:00"),
      icon: HeartPulse,
    },
  ]
}
