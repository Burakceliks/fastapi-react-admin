import { useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { useTranslation } from 'react-i18next'

import { ApiError } from '@admin/api'
import { formatDateTime } from '@admin/i18n'
import { Alert } from '@admin/ui/components/alert'
import { Button } from '@admin/ui/components/button'
import { Input } from '@admin/ui/components/input'
import { QueryError } from '@admin/ui/components/query-error'
import { Skeleton } from '@admin/ui/components/skeleton'

import { passkeyEnabledQuery, passkeyErrorMessage, passkeySupported } from '../../auth/passkey'
import { ConfirmDialog } from '../../shell/confirm-dialog'
import { StatusPill } from '../_shared/status'
import {
  mfaStatusQuery,
  passkeysQuery,
  passwordStatusQuery,
  useAddPasskey,
  useDeletePasskey,
  usePasskeyOptions,
  useRenamePasskey,
  type Passkey,
} from './api'
import {
  confirmationFrom,
  keepAfterFailure,
  optionsForAttempt,
  stillValid,
  type PasskeyConfirmation,
} from './passkey-confirmation'

/**
 * 个人中心「安全」里的通行密钥：添加 · 改名 · 删除。登录页那一侧在 `apps/web/src/routes/_guest/-passkey-sign-in.tsx`。
 *
 * - 浏览器不支持 / 服务端没开时**照样列出已有的**（能删），只是不给「添加」—— 别让人以为钥匙没了
 * - 浏览器那一步被取消不是错误，提示用普通语气（`passkeyErrorMessage` 已经区分）
 * - 🔴 再确认换来的挑战留到用掉或过期为止：取消后再点「添加」直接拿它重来，不再要码（#470，见 `passkey-confirmation.ts`）
 * - 🔴 决定「要不要输密码 / 动态码」的两条查询取不到时显示错误 + 重试、不许提交（硬纪律 9，#470）：
 *   原来按 `data?.has_password` 直接不画输入框，表单照样能交，后端回「当前密码不对」而界面上没地方填
 */
export function PasskeyBlock() {
  const { t } = useTranslation()
  const list = useQuery(passkeysQuery)
  const enabled = useQuery(passkeyEnabledQuery)
  const prepare = usePasskeyOptions()
  const add = useAddPasskey()
  const rename = useRenamePasskey()
  const del = useDeletePasskey()
  const [name, setName] = React.useState('')
  // 添加前本人再确认一次（#457 评审）：有密码的输当前密码，开了二次验证的再输动态码
  const pwd = useQuery(passwordStatusQuery)
  const mfa = useQuery(mfaStatusQuery)
  const [password, setPassword] = React.useState('')
  const [otp, setOtp] = React.useState('')
  const [confirmed, setConfirmed] = React.useState<PasskeyConfirmation | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [editing, setEditing] = React.useState<{ id: string; name: string } | null>(null)
  const [pendingDelete, setPendingDelete] = React.useState<Passkey | null>(null)
  const [deleteError, setDeleteError] = React.useState<string | null>(null)
  const supported = passkeySupported()

  // 挑战到期就丢掉，输入框回来（服务端那份同一时刻过期）
  React.useEffect(() => {
    if (!confirmed) return
    const timer = window.setTimeout(() => setConfirmed(null), Math.max(0, confirmed.until - Date.now()))
    return () => window.clearTimeout(timer)
  }, [confirmed])

  if (list.error) return <QueryError error={list.error} onRetry={() => void list.refetch()} />
  if (!list.data) return <Skeleton className="h-16" />

  async function onAdd(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    let current = stillValid(confirmed, Date.now()) ? confirmed : null
    if (!current) {
      try {
        current = confirmationFrom(await prepare.mutateAsync({ password, otp }), Date.now())
      } catch (err) {
        // 密码 / 动态码没过：服务端回滚了，框里的留着改。网络错误例外 —— 服务端可能已经提交、码已经用掉，留着只会原样再交一次
        if (err instanceof ApiError && err.isNetwork) setOtp('')
        setError(passkeyErrorMessage(err, t))
        return
      }
      // 码已经用掉了：留在框里只会让人原样再交一次
      setPassword('')
      setOtp('')
      setConfirmed(current)
    }
    try {
      await add.mutateAsync({ name: name.trim() || t('我的设备'), options: optionsForAttempt(current, Date.now()) })
      setConfirmed(null)
      setName('')
    } catch (err) {
      if (!keepAfterFailure(err)) setConfirmed(null)
      setError(passkeyErrorMessage(err, t))
    }
  }

  async function onRename(e: React.FormEvent) {
    e.preventDefault()
    if (!editing) return
    setError(null)
    try {
      await rename.mutateAsync({ id: editing.id, name: editing.name.trim() })
      setEditing(null)
    } catch (err) {
      setError(passkeyErrorMessage(err, t))
    }
  }

  const canAdd = supported && enabled.data?.enabled !== false
  const isConfirmed = stillValid(confirmed, Date.now())
  // 已经确认过就用不着这两条查询了，它们后来失败也不挡；后台重取失败但手上还有上次的结果时也不挡
  const statusError = isConfirmed ? null : ((pwd.data ? null : pwd.error) ?? (mfa.data ? null : mfa.error))
  const statusLoading = !isConfirmed && (pwd.isPending || mfa.isPending)

  return (
    <div className="flex flex-col gap-3" data-testid="passkey-block">
      {list.data.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="passkey-empty">
          {t('还没有添加通行密钥。')}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-border/60 rounded-md border" data-testid="passkey-list">
          {list.data.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5" data-testid="passkey-row">
              {editing?.id === p.id ? (
                <form onSubmit={onRename} className="flex flex-1 gap-2">
                  <Input
                    value={editing.name}
                    onChange={(e) => setEditing({ id: p.id, name: e.target.value })}
                    maxLength={64}
                    autoFocus
                    className="h-8"
                    data-testid="passkey-rename-input"
                  />
                  <Button type="submit" size="sm" disabled={rename.isPending || !editing.name.trim()}>
                    {t('保存')}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                    {t('取消')}
                  </Button>
                </form>
              ) : (
                <>
                  <span className="font-medium" data-testid="passkey-name">
                    {p.name}
                  </span>
                  <StatusPill tone={p.backed_up ? 'success' : 'muted'}>
                    {p.backed_up ? t('已同步到云端') : t('只在这台设备上')}
                  </StatusPill>
                  <span className="text-xs text-muted-foreground">
                    {t('添加于 {{time}}', { time: formatDateTime(p.created_time) })}
                    {' · '}
                    {p.last_used_time
                      ? t('最近使用 {{time}}', { time: formatDateTime(p.last_used_time) })
                      : t('还没用它登录过')}
                  </span>
                  <span className="ms-auto flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing({ id: p.id, name: p.name })}>
                      {t('改名')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-destructive"
                      onClick={() => {
                        setDeleteError(null)
                        setPendingDelete(p)
                      }}
                      data-testid="passkey-delete"
                    >
                      {t('删除')}
                    </Button>
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {!supported ? (
        <p className="text-sm text-muted-foreground" data-testid="passkey-unsupported">
          {t('当前浏览器或客户端不支持通行密钥。请用较新的 Chrome、Edge、Safari 或 Firefox 打开网页版。')}
        </p>
      ) : enabled.data?.enabled === false ? (
        <p className="text-sm text-muted-foreground" data-testid="passkey-disabled">
          {t('系统还没有开启通行密钥登录，请联系管理员。')}
        </p>
      ) : null}

      {canAdd ? (
        <form onSubmit={onAdd} className="flex max-w-md flex-col gap-2">
          {statusError ? (
            <QueryError
              error={statusError}
              testId="passkey-reauth-error"
              onRetry={() => {
                if (pwd.error) void pwd.refetch()
                if (mfa.error) void mfa.refetch()
              }}
            />
          ) : (
            <p className="text-sm text-muted-foreground" data-testid="passkey-reauth-hint">
              {isConfirmed
                ? t('已确认是你本人，直接点「添加通行密钥」继续，不用再输一遍。')
                : pwd.data && !pwd.data.has_password
                  ? t('这个账号还没有密码：先在上面「设置密码」里用第三方账号验证身份，再来添加。')
                  : t('添加前要再确认一次是你本人。')}
            </p>
          )}
          {!isConfirmed && pwd.data?.has_password ? (
            <Input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              maxLength={128}
              placeholder={t('当前密码')}
              data-testid="passkey-password-input"
            />
          ) : null}
          {!isConfirmed && mfa.data?.enabled ? (
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              value={otp}
              onChange={(e) => setOtp(e.target.value)}
              maxLength={32}
              placeholder={t('动态码或恢复码')}
              data-testid="passkey-otp-input"
            />
          ) : null}
          <div className="flex gap-2">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={64}
              placeholder={t('起个名字，比如「我的手机」')}
              data-testid="passkey-name-input"
            />
            <Button
              type="submit"
              disabled={add.isPending || prepare.isPending || statusLoading || statusError !== null}
              data-testid="passkey-add"
            >
              {t('添加通行密钥')}
            </Button>
          </div>
        </form>
      ) : null}

      {error ? (
        <Alert tone="danger" data-testid="passkey-error">
          {error}
        </Alert>
      ) : null}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(o) => !o && setPendingDelete(null)}
        title={t('删除通行密钥')}
        description={
          pendingDelete ? t('确定删除「{{name}}」吗？删掉之后就不能再用它登录了。', { name: pendingDelete.name }) : ''
        }
        error={deleteError}
        confirmText={t('删除')}
        destructive
        pending={del.isPending}
        onConfirm={async () => {
          if (!pendingDelete) return
          try {
            await del.mutateAsync(pendingDelete.id)
            setPendingDelete(null)
          } catch (err) {
            setDeleteError(passkeyErrorMessage(err, t))
          }
        }}
      />
    </div>
  )
}
