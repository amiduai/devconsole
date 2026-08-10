const TYPE_LABEL = { bug: 'Bug', feature: '新功能', opt: '优化', todo: '任务' };

const VERB = {
  bug: '请修复',
  feature: '请实现',
  opt: '请优化',
  todo: '请处理',
};

/**
 * Build the prompt to hand an issue to Claude Code / Codex.
 * Deliberately plain text: v0.1 ships "copy to clipboard", not an API call.
 */
export function buildFixPrompt(issue, settings) {
  const lines = [];

  lines.push(`${VERB[issue.type] ?? '请处理'} ${issue.key}。`);
  lines.push('');
  lines.push(`【${TYPE_LABEL[issue.type] ?? '工单'} · ${issue.priority}】${issue.title}`);

  if (settings.project_path) {
    lines.push('');
    lines.push(`项目：${settings.project_name}（${settings.project_path}）`);
  }
  if (issue.env) lines.push(`环境：${issue.env}`);

  const repro = issue.repro.split('\n').map((s) => s.trim()).filter(Boolean);
  if (repro.length) {
    lines.push('');
    lines.push('复现步骤：');
    repro.forEach((step, i) => lines.push(`${i + 1}. ${step.replace(/^\d+[.、)]\s*/, '')}`));
  }

  if (issue.actual) {
    lines.push('');
    lines.push('实际表现：');
    lines.push(issue.actual);
  }

  if (issue.expect) {
    lines.push('');
    lines.push('预期行为：');
    lines.push(issue.expect);
  }

  if (issue.note) {
    lines.push('');
    lines.push('补充：');
    lines.push(issue.note);
  }

  if (issue.raw && issue.raw.trim() && issue.raw.trim() !== issue.title.trim()) {
    lines.push('');
    lines.push('我当时的原话：');
    lines.push(issue.raw.trim());
  }

  if (issue.shots?.length) {
    lines.push('');
    lines.push(`截图：${issue.shots.length} 张，见 Dev Console ${issue.key}（需要我贴给你就说一声）`);
  }

  lines.push('');
  lines.push('要求：');
  lines.push('1. 先分析根因再动手，根因不清楚就先告诉我，不要瞎改');
  lines.push('2. 不要修改无关代码');
  lines.push('3. 改完运行相关检查（typecheck / 相关测试）');
  lines.push('4. 告诉我改了哪些文件，以及一句话根因');
  lines.push('5. 不要自行认为问题已解决，验证由我来做');

  return lines.join('\n');
}
