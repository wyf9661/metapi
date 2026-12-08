import React from 'react';
import CenteredModal from '../../components/CenteredModal.js';
import { StatusPill } from '../../components/StatusText.js';
import { fuzzyMatch } from '../helpers/fuzzySearch.js';
import { tr } from '../../i18n.js';

type AccountModelRow = {
  name: string;
  latencyMs: number | null;
  disabled: boolean;
  isManual?: boolean;
};

type AccountModelModalState = {
  open: boolean;
  newModelPolicy?: 'auto' | 'disable';
  account: any | null;
  models: AccountModelRow[];
  pendingDisabled: Set<string>;
  loading: boolean;
  saving: boolean;
  siteName: string;
  manualModelsInput: string;
  addingManualModels: boolean;
};

type AccountModelsModalProps = {
  modelModal: AccountModelModalState;
  inputStyle: React.CSSProperties;
  onClose: () => void;
  onSave: () => void;
  onRefresh: () => Promise<void> | void;
  onToggleModelDisabled: (modelName: string) => void;
  onNewModelPolicyChange: (policy: 'auto' | 'disable') => void;
  onSetPendingDisabled: (pendingDisabled: Set<string>) => void;
  onManualInputChange: (value: string) => void;
  onAddManualModels: () => Promise<void> | void;
  onRemoveManualModel: (modelName: string) => Promise<void> | void;
  removingManualModelName: string | null;
};

export default function AccountModelsModal({
  modelModal,
  inputStyle,
  onClose,
  onSave,
  onRefresh,
  onToggleModelDisabled,
  onNewModelPolicyChange,
  onSetPendingDisabled,
  onManualInputChange,
  onAddManualModels,
  onRemoveManualModel,
  removingManualModelName,
}: AccountModelsModalProps) {
  const [modelSearch, setModelSearch] = React.useState('');
  const searchQuery = modelSearch.trim();
  const enabledCount = modelModal.models.filter((model) => !modelModal.pendingDisabled.has(model.name)).length;
  const filteredModels = searchQuery
    ? modelModal.models.filter((model) => fuzzyMatch(model.name, searchQuery))
    : modelModal.models;
  return (
    <CenteredModal
      open={modelModal.open}
      onClose={onClose}
      title={modelModal.siteName ? `模型管理 · ${modelModal.siteName}` : tr('模型管理')}
      maxWidth={600}
      footer={(
        <>
          <button onClick={onClose} className="btn btn-ghost">{tr('取消')}</button>
          <button
            onClick={onSave}
            disabled={modelModal.saving || modelModal.loading}
            className="btn btn-primary"
          >
            {modelModal.saving ? <><span className="spinner spinner-sm" />{tr('保存中...')}</> : tr('保存')}
          </button>
        </>
      )}
    >
      {modelModal.loading ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '48px 0', gap: 10 }}>
          <span className="spinner" />
          <span style={{ color: 'var(--color-text-muted)', fontSize: 14 }}>{tr('加载模型列表...')}</span>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {/* The rows below may be a previous result: the list row already says
              so, but opening the modal is exactly where it would be misread. */}
          {(() => {
            const health = modelModal.account?.runtimeHealth;
            const stale = health?.source === 'model-discovery'
              && (health.state === 'unhealthy' || health.state === 'degraded');
            if (!stale) return null;
            return (
              <div
                data-tooltip={health.reason || undefined}
                style={{
                  fontSize: 11,
                  color: 'var(--color-warning)',
                  border: '1px solid color-mix(in srgb, var(--color-warning) 40%, transparent)',
                  background: 'color-mix(in srgb, var(--color-warning) 8%, transparent)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '6px 8px',
                }}
              >
                {tr('上游模型列表刷新失败，下面是最近一次已知的列表')}
                {health.reason ? `（${health.reason}）` : ''}
              </div>
            );
          })()}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              padding: '6px 8px',
              border: '1px solid var(--color-border-light)',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{tr('上游新增模型：')}</span>
            {(['auto', 'disable'] as const).map((policy) => (
              <button
                key={policy}
                className="btn btn-ghost"
                style={{
                  fontSize: 12,
                  padding: '2px 10px',
                  border: `1px solid ${modelModal.newModelPolicy === policy ? 'var(--color-primary)' : 'var(--color-border)'}`,
                  color: modelModal.newModelPolicy === policy ? 'var(--color-primary)' : undefined,
                }}
                onClick={() => onNewModelPolicyChange(policy)}
              >
                {policy === 'auto' ? tr('自动启用') : tr('自动禁用')}
              </button>
            ))}
            <span style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
              {modelModal.newModelPolicy === 'disable'
                ? tr('刷新发现新模型时自动保持禁用，直到你手动启用')
                : tr('刷新发现的新模型立即启用（默认）')}
            </span>
          </div>
          {modelModal.models.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '32px 0' }}>
              <div style={{ fontSize: 32, marginBottom: 8 }}>🤖</div>
              <div style={{ fontSize: 14, color: 'var(--color-text-muted)', marginBottom: 8 }}>{tr('暂无可用模型')}</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 16 }}>{tr('请先点击账号操作栏中的「刷新」或「模型」按钮获取模型')}</div>
              <button
                onClick={() => void onRefresh()}
                className="btn btn-soft-primary"
              >{tr('立即获取模型')}</button>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none' }}>
                  <input
                    type="checkbox"
                    checked={modelModal.pendingDisabled.size === 0}
                    ref={(el) => {
                      if (el) {
                        const total = modelModal.models.length;
                        const disabled = modelModal.models.filter(
                          (model) => modelModal.pendingDisabled.has(model.name),
                        ).length;
                        el.indeterminate = disabled > 0 && disabled < total;
                      }
                    }}
                    onChange={() => {
                      const allEnabled = modelModal.models.every(
                        (model) => !modelModal.pendingDisabled.has(model.name),
                      );
                      onSetPendingDisabled(allEnabled
                        ? new Set(modelModal.models.map((model) => model.name))
                        : new Set());
                    }}
                    style={{ accentColor: 'var(--color-primary)', width: 15, height: 15 }}
                  />
                  <span style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>{tr('已启用')} <strong style={{ color: 'var(--color-text-primary)' }}>{enabledCount}</strong> / {modelModal.models.length} 个模型
                  </span>
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    onClick={() => void onRefresh()}
                    disabled={modelModal.saving}
                    className="btn btn-ghost"
                    style={{ fontSize: 12, padding: '4px 10px' }}
                  >
                    {tr('刷新模型')}
                  </button>
                  <button
                    onClick={() => {
                      const next = new Set<string>();
                      for (const model of modelModal.models) {
                        if (!modelModal.pendingDisabled.has(model.name)) next.add(model.name);
                      }
                      onSetPendingDisabled(next);
                    }}
                    className="btn btn-ghost"
                    style={{ fontSize: 12, padding: '4px 10px' }}
                  >{tr('反选')}</button>
                  <button
                    onClick={() => onSetPendingDisabled(new Set(modelModal.models.map((model) => model.name)))}
                    className="btn btn-ghost"
                    style={{ fontSize: 12, padding: '4px 10px' }}
                  >{tr('全部禁用')}</button>
                  <button
                    onClick={() => onSetPendingDisabled(new Set())}
                    className="btn btn-ghost"
                    style={{ fontSize: 12, padding: '4px 10px' }}
                  >{tr('全部启用')}</button>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder={tr('搜索模型（支持模糊匹配）')}
                  style={{ ...inputStyle, flex: 1, minWidth: 0, padding: '8px 10px', fontSize: 12 }}
                />
                {searchQuery ? (
                  <span style={{ fontSize: 12, color: 'var(--color-text-muted)', whiteSpace: 'nowrap' }}>
                    {filteredModels.length}/{modelModal.models.length}
                  </span>
                ) : null}
                <button
                  onClick={() => setModelSearch('')}
                  disabled={!searchQuery}
                  className="btn btn-ghost"
                  style={{ fontSize: 12, padding: '4px 10px', whiteSpace: 'nowrap' }}
                >
                  {tr('清空')}
                </button>
              </div>

              <div style={{
                maxHeight: 280,
                overflowY: 'auto',
                border: '1px solid var(--color-border-light)',
                borderRadius: 'var(--radius-sm)',
              }}>
                {searchQuery && filteredModels.length === 0 ? (
                  <div style={{ padding: '24px 14px', textAlign: 'center', fontSize: 13, color: 'var(--color-text-muted)' }}>
                    {tr('没有匹配的模型')}
                  </div>
                ) : filteredModels.map((model, idx) => {
                  const isDisabled = modelModal.pendingDisabled.has(model.name);
                  return (
                    <label
                      key={model.name}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: '9px 14px',
                        cursor: 'pointer',
                        background: isDisabled ? 'var(--color-bg)' : undefined,
                        borderBottom: idx < filteredModels.length - 1 ? '1px solid var(--color-border-light)' : undefined,
                        opacity: isDisabled ? 0.55 : 1,
                        transition: 'opacity 0.15s, background 0.15s',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={!isDisabled}
                        onChange={() => onToggleModelDisabled(model.name)}
                        style={{ accentColor: 'var(--color-primary)', width: 15, height: 15, flexShrink: 0 }}
                      />
                      <span style={{ flex: 1, fontSize: 13, fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                        {model.name}
                      </span>
                      {model.latencyMs != null ? (
                        <span style={{ fontSize: 11, color: 'var(--color-text-muted)', flexShrink: 0 }}>
                          {model.latencyMs}ms
                        </span>
                      ) : null}
                      {model.isManual ? (
                        <StatusPill tone="info" style={{ fontSize: 10, flexShrink: 0, padding: '0 4px' }}>{tr('手动')}</StatusPill>
                      ) : null}
                      {model.isManual ? (
                        <button
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void onRemoveManualModel(model.name);
                          }}
                          disabled={removingManualModelName !== null}
                          title={tr('删除该手动模型')}
                          className="btn btn-soft-danger"
                          style={{
                            fontSize: 10,
                            fontWeight: 600,
                            padding: '0 4px',
                            flexShrink: 0,
                            lineHeight: '16px',
                          }}
                        >
                          {removingManualModelName === model.name ? <span className="spinner spinner-sm" /> : tr('删除')}
                        </button>
                      ) : null}
                      {isDisabled ? (
                        <StatusPill tone="danger" style={{ fontSize: 10, flexShrink: 0 }}>{tr('禁用')}</StatusPill>
                      ) : null}
                    </label>
                  );
                })}
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 4 }}>{tr('💡 禁用的模型只对这个 key 生效，同一站点的其他 key 不受影响。')}</div>
            </>
          )}

          <div style={{ marginTop: 16, padding: '12px', background: 'var(--color-bg-inset)', border: '1px solid var(--color-border-light)', borderRadius: 'var(--radius-sm)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--color-text-primary)' }}>{tr('手动添加可用模型')}</div>
            <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginBottom: 8 }}>{tr('如果您的账号支持某些未在上方列表中显示的模型，可以在此手动添加（多个以英文逗号分隔）。')}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                placeholder={tr('例如: gpt-4-custom, claude-3-5-sonnet-20241022')}
                value={modelModal.manualModelsInput}
                onChange={(e) => onManualInputChange(e.target.value)}
                style={{ ...inputStyle, flex: 1, fontFamily: 'var(--font-mono)' }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !modelModal.addingManualModels) {
                    void onAddManualModels();
                  }
                }}
              />
              <button
                disabled={!modelModal.manualModelsInput.trim() || modelModal.addingManualModels}
                onClick={() => void onAddManualModels()}
                className="btn btn-primary btn-sm"
                style={{ whiteSpace: 'nowrap' }}
              >
                {modelModal.addingManualModels ? <span className="spinner spinner-sm" /> : tr('添加')}
              </button>
            </div>
          </div>
        </div>
      )}
    </CenteredModal>
  );
}