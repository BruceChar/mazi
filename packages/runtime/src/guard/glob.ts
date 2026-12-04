/**
 * 最小 glob：路径用 `*`（不跨分隔符）与 `**`（跨层级）；命令串用 `*`（任意字符）。
 * 只服务配置里的白名单/禁用清单，不追求完整 glob 语义。
 */

function escapeRegExp(char: string): string {
    return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

/** 路径 glob：`*` 不跨 `/`，`**` 跨任意层级。 */
export function pathGlobToRegExp(pattern: string): RegExp {
    let out = '^';
    for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i] as string;
        if (char === '*') {
            if (pattern[i + 1] === '*') {
                i += 1;
                if (pattern[i + 1] === '/') {
                    // `**\/` 允许零层目录：a/**\/b 同时匹配 a/b。
                    i += 1;
                    out += '(?:.*/)?';
                } else {
                    out += '.*';
                }
            } else {
                out += '[^/]*';
            }
            continue;
        }
        if (char === '?') {
            out += '[^/]';
            continue;
        }
        out += escapeRegExp(char);
    }
    return new RegExp(`${out}$`);
}

/** 命令/主机 glob：`*` 匹配任意字符（含空格与斜杠）。 */
export function wildcardToRegExp(pattern: string): RegExp {
    let out = '^';
    for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i] as string;
        if (char === '*') {
            out += '.*';
            continue;
        }
        if (char === '?') {
            out += '.';
            continue;
        }
        out += escapeRegExp(char);
    }
    return new RegExp(`${out}$`, 'i');
}

export function matchPathPattern(pattern: string, path: string): boolean {
    return pathGlobToRegExp(pattern).test(path);
}

export function matchWildcard(pattern: string, value: string): boolean {
    return wildcardToRegExp(pattern).test(value);
}
