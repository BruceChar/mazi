/**
 * memory/query.ts —— 检索场景文本。
 *
 * 短问句（“我多大”“继续”）单独作为 embedding query 时缺少指代与话题，
 * 必须把当前问题与最近三轮对话拼成检索场景；只保留最近 3 轮，防止旧话题
 * 稀释当前意图，也防止长回答撑爆 embedding 输入。
 */
const MAX_TURNS = 3;
const MAX_CHARS_PER_TURN = 400;

export interface MemoryQueryTurn {
    readonly role: 'user' | 'assistant';
    readonly text: string;
}

function trimText(text: string): string {
    const codePoints = Array.from(text.trim());
    if (codePoints.length <= MAX_CHARS_PER_TURN) return codePoints.join('');
    return `${codePoints.slice(0, MAX_CHARS_PER_TURN).join('')}…`;
}

export function memoryQueryText(
    statement: string,
    history: readonly MemoryQueryTurn[] = [],
    maxTurns = MAX_TURNS,
): string {
    const current = statement.trim();
    if (history.length === 0) return current;

    const recent = history.slice(-Math.max(0, maxTurns) * 2);
    if (recent.length === 0) return current;
    const lines = recent.map(
        (turn) => `${turn.role === 'user' ? '用户' : '助手'}：${trimText(turn.text)}`,
    );
    return `${current}\n\n[最近对话]\n${lines.join('\n')}`;
}
