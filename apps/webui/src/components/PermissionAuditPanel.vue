<script setup>
/**
 * 权限决策面板 —— 直接展示 guard 的决策记录（intent/settled 合并后）。
 *
 * 只读 GET /api/guard/decisions；每条记录带 verdict、依据、判定理由与结果摘要。
 * 事件链只追加，面板不做任何修改。
 */
import { computed, ref, watch } from 'vue';
import { api } from '../api.js';

const props = defineProps({
    rootGoalId: { type: String, default: '' },
});

const records = ref([]);
const loading = ref(false);
const error = ref('');

const filters = ref({ verdict: '', tool: '', keyword: '', from: '', to: '' });

function dayStart(value) {
    return value ? new Date(value + 'T00:00:00').getTime() : undefined;
}
function dayEnd(value) {
    if (!value) return undefined;
    const date = new Date(value + 'T00:00:00');
    date.setDate(date.getDate() + 1);
    return date.getTime() - 1;
}

const filtered = computed(() => {
    const needle = filters.value.keyword.trim().toLowerCase();
    const from = dayStart(filters.value.from);
    const to = dayEnd(filters.value.to);
    return records.value.filter((record) => {
        if (filters.value.verdict && record.verdict !== filters.value.verdict) return false;
        if (filters.value.tool && record.op?.tool !== filters.value.tool) return false;
        if (from !== undefined && record.at < from) return false;
        if (to !== undefined && record.at > to) return false;
        if (needle) {
            const haystack = [
                record.op?.tool,
                record.op?.target,
                record.detail ?? '',
                ...(record.judge ? [record.judge.reason] : []),
            ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
            if (!haystack.includes(needle)) return false;
        }
        return true;
    });
});

const summary = computed(() => {
    const total = filtered.value.length;
    const count = (verdict) => filtered.value.filter((r) => r.verdict === verdict).length;
    const human = filtered.value.filter((r) => r.basis?.includes('human')).length;
    const judge = filtered.value.filter((r) => r.basis?.includes('judge')).length;
    return { total, allow: count('allow'), deny: count('deny'), human, judge };
});

const toolOptions = computed(() => {
    const seen = new Set();
    for (const record of records.value) if (record.op?.tool) seen.add(record.op.tool);
    return [...seen].sort();
});

const visible = computed(() => [...filtered.value].sort((a, b) => b.at - a.at));

async function reload() {
    loading.value = true;
    error.value = '';
    try {
        const params = new URLSearchParams();
        if (props.rootGoalId) params.set('rootGoalId', props.rootGoalId);
        const data = await api(`/api/guard/decisions?${params}`);
        records.value = data.records ?? [];
    } catch (e) {
        error.value = String(e);
        records.value = [];
    } finally {
        loading.value = false;
    }
}

function resetFilters() {
    filters.value = { verdict: '', tool: '', keyword: '', from: '', to: '' };
}

function fmtTime(at) {
    return new Date(at).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

function verdictClass(verdict) {
    if (verdict === 'allow') return 'ok';
    if (verdict === 'deny') return 'error';
    return 'warn';
}

function verdictLabel(verdict) {
    if (verdict === 'allow') return '放行';
    if (verdict === 'deny') return '拒绝';
    return '待定';
}

function basisLabel(record) {
    const labels = {
        'config-allow': '配置允许',
        'config-deny': '配置禁止',
        'config-ask': '配置要求人审',
        judge: '模型判定',
        human: '人工批准',
        'fail-closed': '失败关闭',
        'no-judge': '无判定器',
    };
    return (record.basis ?? []).map((item) => labels[item] ?? item).join(' · ');
}

watch(() => props.rootGoalId, reload, { immediate: true });
</script>

<template>
    <div class="drawer-body perm-body">
        <div class="perm-head">
            <span class="perm-heading">权限决策</span>
            <button class="ev-toggle" :disabled="loading" @click="reload">
                {{ loading ? '刷新中…' : '刷新' }}
            </button>
        </div>

        <div v-if="error" class="empty-hint">{{ error }}</div>

        <template v-else>
            <div class="perm-summary">
                <div class="perm-stat">
                    <span class="perm-stat-num">{{ summary.total }}</span>
                    <span class="perm-stat-cap">调用</span>
                </div>
                <div class="perm-stat">
                    <span class="perm-stat-num">{{ summary.allow }}</span>
                    <span class="perm-stat-cap">放行</span>
                </div>
                <div class="perm-stat">
                    <span class="perm-stat-num">{{ summary.deny }}</span>
                    <span class="perm-stat-cap">拒绝</span>
                </div>
                <div class="perm-stat">
                    <span class="perm-stat-num">{{ summary.human }}</span>
                    <span class="perm-stat-cap">人工</span>
                </div>
                <div class="perm-stat">
                    <span class="perm-stat-num">{{ summary.judge }}</span>
                    <span class="perm-stat-cap">模型</span>
                </div>
            </div>

            <div class="perm-filters">
                <select v-model="filters.verdict" class="perm-input" title="按结论筛选">
                    <option value="">全部结论</option>
                    <option value="allow">放行</option>
                    <option value="deny">拒绝</option>
                </select>
                <select v-model="filters.tool" class="perm-input" title="按工具筛选">
                    <option value="">全部工具</option>
                    <option v-for="tool in toolOptions" :key="tool" :value="tool">{{ tool }}</option>
                </select>
                <input
                    v-model="filters.keyword"
                    class="perm-input"
                    type="search"
                    placeholder="关键词（目标/理由）"
                />
                <input v-model="filters.from" class="perm-input" type="date" title="起始日期" />
                <input v-model="filters.to" class="perm-input" type="date" title="结束日期" />
                <button class="ev-toggle" @click="resetFilters">重置</button>
            </div>

            <div v-if="visible.length === 0" class="empty-hint">无匹配的决策记录</div>
            <ul v-else class="perm-list">
                <li v-for="record in visible" :key="record.id" class="perm-item" :class="verdictClass(record.verdict)">
                    <div class="perm-item-row">
                        <span class="perm-time">{{ fmtTime(record.at) }}</span>
                        <span class="perm-badge" :class="verdictClass(record.verdict)">
                            {{ verdictLabel(record.verdict) }}
                        </span>
                        <span class="perm-tool">{{ record.op?.tool }}</span>
                        <span v-if="record.op?.action" class="perm-badge actor">
                            {{ record.op.action }}
                        </span>
                    </div>
                    <div class="perm-basis">{{ basisLabel(record) }}</div>
                    <div v-if="record.op?.target" class="perm-basis">{{ record.op.target }}</div>
                    <div v-if="record.detail" class="perm-meta">{{ record.detail }}</div>
                    <div v-if="record.judge" class="perm-meta">
                        <span>{{ record.judge.model }}</span>
                        <span>置信 {{ record.judge.confidence }}</span>
                        <span>风险 {{ record.judge.risk }}</span>
                    </div>
                    <div class="perm-meta">
                        <span v-if="record.outcome">状态 {{ record.outcome.status }}</span>
                        <span v-if="record.human">人工 {{ record.human.decision }}</span>
                        <span v-if="record.correlation?.goalId">goal {{ record.correlation.goalId }}</span>
                        <span v-if="record.config?.digest">config {{ record.config.digest.slice(0, 8) }}</span>
                    </div>
                </li>
            </ul>
        </template>
    </div>
</template>

<style scoped>
.perm-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px;
    overflow-y: auto;
}
.perm-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
}
.perm-heading {
    font-weight: 600;
    font-size: 13px;
}
.perm-summary {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 8px;
}
.perm-stat {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 8px 4px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-panel);
}
.perm-stat-num {
    font-size: 18px;
    font-weight: 600;
}
.perm-stat-cap {
    font-size: 11px;
    color: var(--fg-secondary);
}
.perm-filters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}
.perm-input {
    flex: 1 1 40%;
    min-width: 90px;
    padding: 5px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-panel);
    color: var(--fg);
    font-size: 12px;
}
.perm-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}
.perm-item {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-left: 3px solid var(--border);
    border-radius: 8px;
    background: var(--bg-panel);
}
.perm-item.ok {
    border-left-color: var(--ok);
}
.perm-item.error {
    border-left-color: var(--error);
}
.perm-item.warn {
    border-left-color: var(--warn);
}
.perm-item.info {
    border-left-color: var(--tool);
}
.perm-item-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}
.perm-time {
    font-size: 11px;
    color: var(--fg-secondary);
    font-variant-numeric: tabular-nums;
}
.perm-badge {
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 11px;
    line-height: 1.5;
}
.perm-badge.actor {
    background: var(--accent-soft);
    color: var(--accent-text);
}
.perm-badge.ok {
    background: var(--ok-soft);
    color: var(--ok);
}
.perm-badge.error {
    background: var(--error-soft);
    color: var(--error);
}
.perm-badge.warn {
    background: var(--warn-soft);
    color: var(--warn);
}
.perm-badge.info {
    background: var(--tool-soft);
    color: var(--tool);
}
.perm-tool {
    font-family: ui-monospace, monospace;
    font-size: 11px;
    color: var(--fg);
}
.perm-basis {
    margin-top: 4px;
    font-size: 12px;
    color: var(--fg);
    word-break: break-word;
}
.perm-meta {
    margin-top: 4px;
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 11px;
    color: var(--fg-tertiary);
}
</style>
