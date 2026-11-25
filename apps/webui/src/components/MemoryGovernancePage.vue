<script setup>
/**
 * MemoryGovernancePage — 用户中心「记忆」面板（docs/webui.md §3.2）。
 *
 * 面板化：根节点是 .uc-panel，不再自带页头 / 返回按钮 / 整页滚动与左右分栏；
 * 滚动与页面边距由 UserCenterPage 的 .uc-body 统一承载。
 *
 * 治理优先：待确认候选置顶，支持确认、纠正（版本切换）与删除（二次确认后落墓碑）。
 * 数据源：GET /api/memory?status=all，按用户与当前项目过滤。
 */
import { computed, onMounted, ref } from 'vue';
import { api } from '../api.js';
import {
    MEMORY_PANEL_CATEGORIES,
    MEMORY_PANEL_STATUS_OPTIONS,
    countMemoryCategories,
    filterMemoryPanel,
    formatMemoryPanelTime,
    groupMemoryPanel,
    memoryConfidenceLabel,
    memoryIdentityOptions,
    memoryKindLabel,
    memoryPanelState,
    memoryPanelStateLabel,
    memoryProvenanceLabel,
    sortMemoryPanel,
    summarizeMemoryPanel,
} from '../scripts/memory-panel.ts';

const props = defineProps({
    projectId: { type: String, default: '' },
});

const userId = ref(localStorage.getItem('mazi.memory.userId') || 'local');
const query = ref('');
const appliedQuery = ref('');
const statusFilter = ref('all');
const categoryFilter = ref('all');
const rows = ref([]);
const loading = ref(false);
const error = ref('');
const notice = ref('');
const composeOpen = ref(false);
const editingId = ref('');
const editText = ref('');
const pendingDeleteId = ref('');
const form = ref({
    kind: 'preference',
    text: '',
    tags: '',
    inferred: false,
});

const sortedRows = computed(() => sortMemoryPanel(rows.value));
const queryAppliedByServer = computed(() => appliedQuery.value.length > 0);
const queryRows = computed(() =>
    filterMemoryPanel(sortedRows.value, {
        query: appliedQuery.value,
        queryAppliedByServer: queryAppliedByServer.value,
    }),
);
const statusRows = computed(() =>
    filterMemoryPanel(sortedRows.value, {
        status: statusFilter.value,
        query: appliedQuery.value,
        queryAppliedByServer: queryAppliedByServer.value,
    }),
);
const categoryCounts = computed(() => countMemoryCategories(statusRows.value));
const visibleGroups = computed(() =>
    groupMemoryPanel(sortedRows.value, {
        status: statusFilter.value,
        query: appliedQuery.value,
        queryAppliedByServer: queryAppliedByServer.value,
        category: categoryFilter.value,
    }),
);
const visibleCount = computed(() =>
    visibleGroups.value.reduce((total, group) => total + group.count, 0),
);
const summary = computed(() => summarizeMemoryPanel(queryRows.value));
const identityOptions = computed(() => memoryIdentityOptions(rows.value, userId.value));

onMounted(load);

async function load() {
    loading.value = true;
    error.value = '';
    notice.value = '';
    pendingDeleteId.value = '';
    appliedQuery.value = query.value.trim();
    try {
        const normalizedUserId = userId.value.trim() || 'local';
        localStorage.setItem('mazi.memory.userId', normalizedUserId);
        rows.value = await fetchRows(normalizedUserId);
        editingId.value = '';
    } catch (err) {
        error.value = String(err);
    } finally {
        loading.value = false;
    }
}

async function createMemory() {
    const text = form.value.text.trim();
    if (!text) return;
    const inferred = form.value.inferred;
    loading.value = true;
    error.value = '';
    notice.value = '';
    try {
        await api('/api/memory', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                userId: userId.value.trim() || 'local',
                kind: form.value.kind,
                text,
                ...(props.projectId ? { projectId: props.projectId } : {}),
                tags: form.value.tags
                    .split(',')
                    .map((tag) => tag.trim())
                    .filter(Boolean),
                ...(inferred
                    ? {
                          provenance: {
                              source: 'model_inferred',
                              confidence: 'pending_confirmation',
                          },
                      }
                    : {}),
            }),
        });
        form.value.text = '';
        form.value.tags = '';
        composeOpen.value = false;
        notice.value = inferred
            ? '候选记忆已写入，确认后才会参与召回。'
            : '记忆已写入。';
        await reloadRows();
    } catch (err) {
        error.value = String(err);
    } finally {
        loading.value = false;
    }
}

async function act(memoryId, action, text) {
    loading.value = true;
    error.value = '';
    notice.value = '';
    pendingDeleteId.value = '';
    try {
        const data = await api(`/api/memory/${encodeURIComponent(memoryId)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...(text !== undefined ? { text } : {}) }),
        });
        editingId.value = '';
        notice.value =
            action === 'confirm'
                ? '已确认，该记忆会参与后续召回。'
                : `已纠正为 v${data.item?.version ?? '?'}，旧版本保留可回溯。`;
        await reloadRows();
    } catch (err) {
        error.value = String(err);
    } finally {
        loading.value = false;
    }
}

async function forget(memoryId) {
    if (pendingDeleteId.value !== memoryId) {
        pendingDeleteId.value = memoryId;
        notice.value = '再次点击「确认删除」才会删除；删除后留下墓碑且不再参与召回。';
        return;
    }
    loading.value = true;
    error.value = '';
    notice.value = '';
    pendingDeleteId.value = '';
    try {
        await api(`/api/memory/${encodeURIComponent(memoryId)}`, { method: 'DELETE' });
        notice.value = '记忆已删除并留下墓碑，后续召回不会再次使用。';
        await reloadRows();
    } catch (err) {
        error.value = String(err);
    } finally {
        loading.value = false;
    }
}

function beginCorrect(item) {
    editingId.value = item.id;
    editText.value = item.text;
    pendingDeleteId.value = '';
}

function toggleCompose() {
    composeOpen.value = !composeOpen.value;
    error.value = '';
}

function stateOf(item) {
    return memoryPanelState(item);
}

function importanceOf(item) {
    return Number(item.importance ?? 0).toFixed(2);
}

async function reloadRows() {
    rows.value = await fetchRows(userId.value.trim() || 'local');
}

async function fetchRows(normalizedUserId) {
    const params = new URLSearchParams({
        userId: normalizedUserId,
        status: 'all',
        limit: '200',
    });
    if (query.value.trim()) params.set('query', query.value.trim());
    if (props.projectId) params.set('projectId', props.projectId);
    const data = await api(`/api/memory?${params.toString()}`);
    return data.items ?? [];
}
</script>

<template>
    <div class="uc-panel memory-panel">
        <div class="uc-meta memory-summary">
            <span class="memory-summary-total">共 {{ summary.total }} 条</span>
            <span class="memory-pill active">生效 {{ summary.active }}</span>
            <span class="memory-pill pending">待确认 {{ summary.pending }}</span>
            <span class="memory-pill archived">归档 {{ summary.archived }}</span>
        </div>

        <div class="memory-toolbar">
            <div class="memory-search">
                <input
                    v-model="query"
                    placeholder="按语义召回…"
                    @keydown.enter="load"
                />
                <button type="button" :disabled="loading" @click="load">
                    {{ loading ? '加载中…' : '召回' }}
                </button>
            </div>
            <label class="memory-filter">
                状态
                <select v-model="statusFilter">
                    <option
                        v-for="option in MEMORY_PANEL_STATUS_OPTIONS"
                        :key="option.id"
                        :value="option.id"
                    >
                        {{ option.label }}
                    </option>
                </select>
            </label>
            <button type="button" class="memory-action" @click="toggleCompose">
                {{ composeOpen ? '收起记录' : '+ 手动记录' }}
            </button>
        </div>

        <div class="memory-categories" role="tablist" aria-label="记忆分类">
            <button
                type="button"
                role="tab"
                class="memory-category"
                :class="{ active: categoryFilter === 'all' }"
                :aria-selected="categoryFilter === 'all'"
                @click="categoryFilter = 'all'"
            >
                全部分类
                <span>{{ statusRows.length }}</span>
            </button>
            <button
                v-for="category in MEMORY_PANEL_CATEGORIES"
                :key="category.id"
                type="button"
                role="tab"
                class="memory-category"
                :class="{ active: categoryFilter === category.id }"
                :aria-selected="categoryFilter === category.id"
                @click="categoryFilter = category.id"
            >
                {{ category.label }}
                <span>{{ categoryCounts[category.id] }}</span>
            </button>
        </div>

        <div class="memory-context">
            <label>
                身份
                <select v-model="userId" @change="load">
                    <option
                        v-for="option in identityOptions"
                        :key="option.id"
                        :value="option.id"
                    >
                        {{ option.label }}
                    </option>
                </select>
            </label>
            <span v-if="projectId" class="memory-project">
                项目 <code>{{ projectId }}</code>
            </span>
            <span class="memory-hint">跨会话长期资产；待确认候选确认后才参与召回</span>
        </div>

        <p v-if="error" class="memory-error">{{ error }}</p>
        <p v-if="notice" class="memory-notice">{{ notice }}</p>

        <section v-if="composeOpen" class="memory-compose">
            <div class="memory-compose-head">
                <strong>手动记录</strong>
                <span>显式事实直接生效；勾选推断则进入待确认。</span>
            </div>
            <div class="memory-compose-grid">
                <label>
                    类型
                    <select v-model="form.kind">
                        <option value="preference">偏好</option>
                        <option value="fact">事实</option>
                        <option value="episode">情境</option>
                        <option value="behavior">行为</option>
                        <option value="decision">决策</option>
                        <option value="relationship">关系</option>
                    </select>
                </label>
                <label>
                    标签
                    <input v-model="form.tags" placeholder="风格, 输出偏好" />
                </label>
                <label class="memory-compose-text">
                    内容
                    <textarea
                        v-model="form.text"
                        rows="3"
                        placeholder="例如：回答先给结论，再给证据"
                    ></textarea>
                </label>
            </div>
            <div class="memory-compose-actions">
                <label class="memory-check">
                    <input v-model="form.inferred" type="checkbox" />
                    作为模型推断候选，等待人工确认
                </label>
                <button
                    class="memory-primary"
                    type="button"
                    :disabled="loading || !form.text.trim()"
                    @click="createMemory"
                >
                    {{ form.inferred ? '保存候选' : '保存记忆' }}
                </button>
            </div>
        </section>

        <div v-if="loading && !rows.length" class="empty-hint">加载中…</div>
        <div v-else-if="!rows.length" class="empty-hint">
            还没有长期记忆。后续会话的显式事实与候选会出现在这里。
        </div>
        <div v-else-if="!visibleCount && categoryFilter === 'all'" class="empty-hint">
            当前筛选下没有记忆，换个说法召回，或检查状态与分类筛选。
        </div>
        <div v-else class="memory-groups">
            <section
                v-for="group in visibleGroups"
                :key="group.id"
                class="memory-group"
            >
                <div class="memory-group-head">
                    <h3>{{ group.label }}</h3>
                    <span class="memory-group-count">{{ group.count }} 条</span>
                    <span class="memory-group-description">{{ group.description }}</span>
                </div>
                <div v-if="group.count" class="memory-list">
                    <article
                        v-for="item in group.items"
                        :key="item.id"
                        class="memory-card"
                        :class="`is-${stateOf(item)}`"
                    >
                <div class="memory-card-head">
                    <span class="memory-kind">{{ memoryKindLabel(item.kind) }}</span>
                    <span class="memory-state" :class="`is-${stateOf(item)}`">
                        {{ memoryPanelStateLabel(item) }}
                    </span>
                    <span class="memory-confidence">{{ memoryConfidenceLabel(item) }}</span>
                    <span class="memory-version">v{{ item.version ?? 1 }}</span>
                </div>

                <template v-if="editingId === item.id">
                    <textarea v-model="editText" rows="3"></textarea>
                    <div class="memory-actions">
                        <button
                            type="button"
                            :disabled="loading"
                            @click="act(item.id, 'correct', editText)"
                        >
                            保存纠正
                        </button>
                        <button type="button" @click="editingId = ''">取消</button>
                    </div>
                </template>
                <template v-else>
                    <p class="memory-text">{{ item.text }}</p>
                    <div class="memory-meta">
                        <span>{{ memoryProvenanceLabel(item) }}</span>
                        <span>重要度 {{ importanceOf(item) }}</span>
                        <span>{{ formatMemoryPanelTime(item.createdAt) }}</span>
                    </div>
                    <div class="memory-tags">
                        <span
                            v-for="tag in item.tags ?? []"
                            :key="tag"
                            class="memory-tag"
                        >
                            {{ tag }}
                        </span>
                        <span v-if="item.projectId" class="memory-tag project">
                            {{ item.projectId }}
                        </span>
                    </div>
                    <div class="memory-actions">
                        <button
                            v-if="stateOf(item) === 'pending'"
                            type="button"
                            class="memory-confirm"
                            :disabled="loading"
                            @click="act(item.id, 'confirm')"
                        >
                            确认
                        </button>
                        <button type="button" :disabled="loading" @click="beginCorrect(item)">
                            纠正
                        </button>
                        <button
                            type="button"
                            class="danger"
                            :disabled="loading"
                            @click="forget(item.id)"
                        >
                            {{ pendingDeleteId === item.id ? '确认删除' : '删除' }}
                        </button>
                        <button
                            v-if="pendingDeleteId === item.id"
                            type="button"
                            @click="pendingDeleteId = ''"
                        >
                            取消
                        </button>
                    </div>
                </template>
                    </article>
                </div>
                <div v-else class="empty-hint">这个分类下还没有记忆。</div>
            </section>
        </div>
    </div>
</template>

<style scoped>
/* 面板化：不占整页高度、不自带滚动；滚动由 .uc-body 承载。 */
.memory-panel {
    display: flex;
    flex-direction: column;
    gap: 12px;
}
.memory-summary {
    justify-content: flex-start;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 0;
}
.memory-summary-total {
    font-size: 13px;
    color: var(--fg-secondary);
}
.memory-pill {
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 11px;
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}
.memory-pill.active {
    background: var(--ok-soft);
    color: var(--ok);
}
.memory-pill.pending {
    background: var(--warn-soft);
    color: var(--warn);
}
.memory-pill.archived {
    background: var(--bg-hover);
    color: var(--fg-tertiary);
}
.memory-toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.memory-categories {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
}
.memory-panel .memory-category {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    border-color: var(--border);
    background: var(--bg-panel);
    color: var(--fg-secondary);
    font-size: 12px;
    line-height: 18px;
}
.memory-panel .memory-category:hover:not(.active) {
    background: var(--bg-hover);
}
.memory-panel .memory-category.active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
}
.memory-category span {
    min-width: 16px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--bg-hover);
    color: var(--fg-tertiary);
    font-size: 10px;
    line-height: 16px;
    text-align: center;
    font-variant-numeric: tabular-nums;
}
.memory-panel .memory-category.active span {
    background: var(--bg-panel);
    color: var(--accent-text);
}
.memory-search {
    display: flex;
    flex: 1 1 260px;
    min-width: 220px;
    gap: 6px;
}
.memory-search input {
    flex: 1;
    min-width: 0;
}
.memory-filter {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--fg-secondary);
}
.memory-filter select {
    width: auto;
    min-width: 76px;
}
.memory-context {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 12px;
    font-size: 11px;
    color: var(--fg-tertiary);
}
.memory-context label {
    display: flex;
    align-items: center;
    gap: 5px;
}
.memory-context select {
    width: auto;
    min-width: 110px;
}
.memory-project code {
    font-size: 10px;
    color: var(--fg-secondary);
}
.memory-hint {
    margin-left: auto;
}
.memory-panel input,
.memory-panel select,
.memory-panel textarea {
    box-sizing: border-box;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    color: var(--fg);
    padding: 6px 8px;
    font: inherit;
    font-size: 12px;
}
.memory-panel textarea {
    width: 100%;
    resize: vertical;
}
.memory-panel button {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-panel);
    color: var(--fg);
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
}
.memory-panel button:hover:not(:disabled) {
    background: var(--bg-hover);
}
.memory-panel button:disabled {
    opacity: 0.55;
    cursor: default;
}
.memory-action {
    margin-left: auto;
}
.memory-primary,
.memory-confirm {
    background: var(--accent);
    border-color: transparent;
    color: #fff;
}
.memory-primary {
    padding: 6px 14px;
}
.memory-compose {
    border: 1px solid var(--border-soft);
    border-radius: var(--radius-md);
    background: var(--bg-panel);
    padding: 12px;
}
.memory-compose-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin-bottom: 10px;
}
.memory-compose-head strong {
    font-size: 13px;
}
.memory-compose-head span {
    font-size: 11px;
    color: var(--fg-tertiary);
}
.memory-compose-grid {
    display: grid;
    grid-template-columns: minmax(120px, 160px) minmax(0, 1fr);
    gap: 10px;
}
.memory-compose label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 11px;
    color: var(--fg-secondary);
}
.memory-compose-text {
    grid-column: 1 / -1;
}
.memory-compose-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 10px;
}
.memory-compose .memory-check {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 6px;
}
.memory-check input {
    width: auto;
}
.memory-error,
.memory-notice {
    margin: 0;
    font-size: 12px;
}
.memory-error {
    color: var(--error);
}
.memory-notice {
    color: var(--ok);
}
.memory-groups {
    display: flex;
    flex-direction: column;
    gap: 16px;
}
.memory-group {
    display: flex;
    flex-direction: column;
    gap: 8px;
}
.memory-group-head {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 10px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border-soft);
}
.memory-group-head h3 {
    margin: 0;
    color: var(--fg);
    font-size: 13px;
    font-weight: 600;
}
.memory-group-count {
    color: var(--fg-tertiary);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
}
.memory-group-description {
    flex: 1 1 300px;
    color: var(--fg-tertiary);
    font-size: 11px;
}
.memory-list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    align-content: start;
    gap: 10px;
}
.memory-card {
    min-width: 0;
    padding: 12px;
    border: 1px solid var(--border-soft);
    border-radius: var(--radius-md);
    background: var(--bg);
}
.memory-card.is-pending {
    border-color: var(--warn);
}
.memory-card.is-archived {
    opacity: 0.72;
}
.memory-card-head {
    display: flex;
    align-items: center;
    gap: 6px;
}
.memory-kind,
.memory-state,
.memory-tag {
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--bg-hover);
    color: var(--fg-secondary);
    font-size: 10px;
    line-height: 17px;
}
.memory-state.is-active {
    background: var(--ok-soft);
    color: var(--ok);
}
.memory-card.is-pending .memory-state,
.memory-state.is-pending {
    background: var(--warn-soft);
    color: var(--warn);
}
.memory-confidence {
    color: var(--fg-tertiary);
    font-size: 10px;
}
.memory-version {
    margin-left: auto;
    color: var(--fg-tertiary);
    font-size: 10px;
    font-variant-numeric: tabular-nums;
}
.memory-text {
    margin: 10px 0 8px;
    color: var(--fg);
    font-size: 13px;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}
.memory-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    color: var(--fg-tertiary);
    font-size: 11px;
}
.memory-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 8px 0 0;
}
.memory-tag.project {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.memory-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 10px;
}
.memory-actions button {
    padding: 3px 9px;
    font-size: 11px;
}
.memory-actions .danger {
    color: var(--error);
}
@media (max-width: 720px) {
    .memory-compose-grid {
        grid-template-columns: 1fr;
    }
    .memory-hint {
        margin-left: 0;
    }
}
</style>
