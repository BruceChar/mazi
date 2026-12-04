/**
 * 会话内审批记忆：只绑定"同一工具 + 同一目标 + 同一参数"的完全重复。
 * 批准一次 `ping baidu.com` 不会顺带批准 `ping bilibili.com`。
 */

export class GuardApprovalMemory {
    private readonly keys = new Set<string>();

    static keyOf(input: {
        sessionId?: string;
        tool: string;
        target: string;
        argsDigest: string;
    }): string {
        return [input.sessionId ?? '-', input.tool, input.target, input.argsDigest].join('|');
    }

    has(key: string): boolean {
        return this.keys.has(key);
    }

    grant(key: string): void {
        this.keys.add(key);
    }

    revoke(key: string): void {
        this.keys.delete(key);
    }

    clear(): void {
        this.keys.clear();
    }
}
