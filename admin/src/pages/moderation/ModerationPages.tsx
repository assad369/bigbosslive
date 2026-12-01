import { useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Drawer,
  Form,
  Image,
  Input,
  Segmented,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AdminDevice,
  DeviceAccount,
  DeviceBanSummary,
  DeviceCascadeRow,
  DeviceCascadeStatus,
  PkBattle,
} from '@bigboss/shared';
import { get, send } from '../../lib/api';
import { ago, dateTime, diamonds, num } from '../../lib/format';
import {
  ActionButton,
  FilterBar,
  PageHeader,
  StatusTag,
  UserCell,
  type Brief,
} from '../../components/common';
import { ServerTable } from '../../components/ServerTable';
import { FormModal } from '../../components/FormModal';
import {
  DeviceActions,
  DeviceBanPreview,
  DeviceBanTag,
  DeviceCell,
} from '../../components/DeviceBans';
import { useAuth } from '../../auth/useAuth';

// ── Reports ──────────────────────────────────────────────────────────────────────

interface ReportRow {
  _id: string;
  reporter: Brief | null;
  targetUser: Brief | null;
  /** Who wrote the reported message, post or comment. */
  author: Brief | null;
  targetType: string;
  targetId: string;
  reason: string;
  details: string;
  status: string;
  priority: 'urgent' | 'normal';
  snapshot: {
    authorId: string | null;
    text: string | null;
    mediaUrl: string | null;
    createdAt: string | null;
  } | null;
  resolution: { by: string; action: string; note: string | null; at: string } | null;
  createdAt: string;
}

export function ReportsPage() {
  const { can } = useAuth();
  const [status, setStatus] = useState<string | undefined>('open');
  const [targetType, setTargetType] = useState<string | undefined>();
  const [resolving, setResolving] = useState<ReportRow | null>(null);
  // Open child-safety reports, whatever the filters: they come first and must not wait.
  const urgent = useQuery({
    queryKey: ['reports', 'urgent'],
    queryFn: () =>
      get<{ urgentOpen: number }>('/admin/reports', { status: 'open', page: 1, pageSize: 1 }),
    refetchInterval: 60_000,
  });
  const urgentOpen = urgent.data?.urgentOpen ?? 0;

  return (
    <>
      <PageHeader
        title="Reports"
        subtitle="User reports across profiles, rooms, posts and messages"
      />
      {urgentOpen > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message={`${urgentOpen} open child-safety report${urgentOpen === 1 ? '' : 's'}`}
          description="Review these first. Remove the content, ban the account, keep the evidence, and report confirmed child sexual abuse material to NCMEC or the relevant authority (docs/PLAY_STORE.md, child safety)."
        />
      )}
      <ServerTable<ReportRow>
        queryKey="reports"
        url="/admin/reports"
        filters={{ status, targetType }}
        rowKey="_id"
        toolbar={
          <FilterBar>
            <Select
              allowClear
              placeholder="Status"
              value={status}
              onChange={setStatus}
              style={{ width: 130 }}
              options={['open', 'resolved', 'dismissed'].map((s) => ({ value: s, label: s }))}
            />
            <Select
              allowClear
              placeholder="Target"
              value={targetType}
              onChange={setTargetType}
              style={{ width: 130 }}
              options={[
                'user',
                'room',
                'post',
                'comment',
                'live_message',
                'dm',
                'concern',
                'message',
              ].map((s) => ({
                value: s,
                label: s,
              }))}
            />
          </FilterBar>
        }
        expandable={{
          expandedRowRender: (r) => (
            <Typography.Paragraph style={{ margin: 0 }}>
              {r.snapshot && (
                <>
                  <b>Reported content</b>
                  {r.snapshot.createdAt && <> ({dateTime(r.snapshot.createdAt)})</>}:{' '}
                  {r.snapshot.text ?? <i>no text</i>}
                  {r.snapshot.mediaUrl &&
                    (/\.(m4a|aac|mp3|ogg|wav)(\?|$)/i.test(r.snapshot.mediaUrl) ? (
                      <audio controls src={r.snapshot.mediaUrl} style={{ display: 'block' }} />
                    ) : (
                      <Image
                        width={160}
                        src={r.snapshot.mediaUrl}
                        style={{ display: 'block', marginTop: 8 }}
                      />
                    ))}
                  <br />
                </>
              )}
              <b>Reporter's note:</b> {r.details || <i>No details</i>}
              {r.resolution && (
                <>
                  <br />
                  <b>Resolution:</b> {r.resolution.action} — {r.resolution.note ?? ''} (
                  {dateTime(r.resolution.at)})
                </>
              )}
            </Typography.Paragraph>
          ),
        }}
        columns={[
          { title: 'Reported', dataIndex: 'createdAt', render: ago },
          { title: 'Reporter', key: 'reporter', render: (_, r) => <UserCell user={r.reporter} /> },
          {
            title: 'Target',
            key: 'target',
            render: (_, r) =>
              r.targetUser ? (
                <UserCell user={r.targetUser} />
              ) : r.author ? (
                <Space direction="vertical" size={0}>
                  <Tag>{r.targetType}</Tag>
                  <UserCell user={r.author} />
                </Space>
              ) : (
                <Space>
                  <Tag>{r.targetType}</Tag>
                  <Typography.Text code copyable>
                    {r.targetId}
                  </Typography.Text>
                </Space>
              ),
          },
          {
            title: 'Reason',
            key: 'reason',
            render: (_, r) =>
              r.priority === 'urgent' ? (
                <Tag color="red">URGENT · {r.reason.replace(/_/g, ' ')}</Tag>
              ) : (
                <Tag color="volcano">{r.reason}</Tag>
              ),
          },
          { title: 'Status', dataIndex: 'status', render: (s: string) => <StatusTag status={s} /> },
          {
            title: '',
            key: 'a',
            render: (_, r) =>
              r.status === 'open' &&
              can('reports.resolve') && (
                <Button size="small" onClick={() => setResolving(r)}>
                  Resolve
                </Button>
              ),
          },
        ]}
      />
      <FormModal<{ status: string; action: string; note: string }>
        open={Boolean(resolving)}
        title="Resolve report"
        onClose={() => setResolving(null)}
        initialValues={{ status: 'resolved', action: 'warned' }}
        invalidate={[['reports']]}
        submit={(v) => send('post', `/admin/reports/${resolving!._id}/resolve`, v)}
      >
        {() => (
          <>
            <Form.Item name="status" label="Outcome" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'resolved', label: 'Resolved (action taken)' },
                  { value: 'dismissed', label: 'Dismissed (no violation)' },
                ]}
              />
            </Form.Item>
            <Form.Item name="action" label="Action" rules={[{ required: true }]}>
              <Select
                options={[
                  'warned',
                  'content_removed',
                  'user_banned',
                  'room_ended',
                  'no_action',
                ].map((a) => ({ value: a, label: a.replace(/_/g, ' ') }))}
              />
            </Form.Item>
            <Form.Item name="note" label="Internal note">
              <Input.TextArea rows={3} maxLength={500} />
            </Form.Item>
            <Typography.Text type="secondary">
              Ban users or end rooms from their detail pages; this records the decision.
            </Typography.Text>
          </>
        )}
      </FormModal>
    </>
  );
}

// ── Account deletion requests (the public web page, Play's deletion URL) ────────────

interface DeletionRequestRow {
  _id: string;
  contact: string;
  reason: string;
  status: 'pending' | 'done' | 'rejected';
  resolvedUser: Brief | null;
  note: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export function DeletionRequestsPage() {
  const [status, setStatus] = useState<string | undefined>('pending');
  const [resolving, setResolving] = useState<DeletionRequestRow | null>(null);
  return (
    <>
      <PageHeader
        title="Deletion requests"
        subtitle="Account deletions asked for on the website. Match the contact to an account, then delete it."
      />
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="Verify before deleting"
        description="Only delete when the email, phone or ID clearly belongs to the requester (for example, they wrote from that email, or confirm a detail only the owner knows). Deletion is permanent. Settle a pending withdrawal first."
      />
      <ServerTable<DeletionRequestRow>
        queryKey="deletion-requests"
        url="/admin/deletion-requests"
        filters={{ status }}
        rowKey="_id"
        toolbar={
          <FilterBar>
            <Select
              allowClear
              placeholder="Status"
              value={status}
              onChange={setStatus}
              style={{ width: 130 }}
              options={['pending', 'done', 'rejected'].map((s) => ({ value: s, label: s }))}
            />
          </FilterBar>
        }
        columns={[
          { title: 'Requested', dataIndex: 'createdAt', render: ago },
          {
            title: 'Contact',
            dataIndex: 'contact',
            render: (c: string) => <Typography.Text copyable>{c}</Typography.Text>,
          },
          {
            title: 'Reason',
            dataIndex: 'reason',
            render: (r: string) => r || <i>None given</i>,
          },
          { title: 'Status', dataIndex: 'status', render: (s: string) => <StatusTag status={s} /> },
          {
            title: 'Account',
            key: 'user',
            render: (_, r) => (r.resolvedUser ? <UserCell user={r.resolvedUser} /> : r.note),
          },
          {
            title: '',
            key: 'a',
            render: (_, r) =>
              r.status === 'pending' && (
                <Button size="small" onClick={() => setResolving(r)}>
                  Resolve
                </Button>
              ),
          },
        ]}
      />
      <FormModal<{ action: 'delete' | 'reject'; user?: string; note?: string }>
        open={Boolean(resolving)}
        title={`Deletion request from ${resolving?.contact ?? ''}`}
        onClose={() => setResolving(null)}
        initialValues={{ action: 'delete' }}
        invalidate={[['deletion-requests']]}
        okText="Confirm"
        submit={(v) =>
          send('post', `/admin/deletion-requests/${resolving!._id}/resolve`, {
            action: v.action,
            ...(v.action === 'delete' ? { user: v.user } : {}),
            note: v.note?.trim() || (v.action === 'delete' ? null : undefined),
          })
        }
      >
        {(form) => (
          <>
            <Form.Item name="action" label="Outcome" rules={[{ required: true }]}>
              <Select
                options={[
                  { value: 'delete', label: 'Delete the account' },
                  { value: 'reject', label: 'Reject (could not verify, or no account)' },
                ]}
              />
            </Form.Item>
            <Form.Item noStyle shouldUpdate>
              {() =>
                form.getFieldValue('action') === 'delete' ? (
                  <Form.Item
                    name="user"
                    label="Account (short ID, uid, email or phone)"
                    rules={[{ required: true }]}
                  >
                    <Input />
                  </Form.Item>
                ) : null
              }
            </Form.Item>
            <Form.Item
              name="note"
              label="Note"
              rules={[
                ({ getFieldValue }) => ({
                  required: getFieldValue('action') === 'reject',
                  min: 3,
                  message: 'Say why (at least 3 characters)',
                }),
              ]}
            >
              <Input.TextArea rows={3} maxLength={500} />
            </Form.Item>
          </>
        )}
      </FormModal>
    </>
  );
}

// ── Feed moderation ───────────────────────────────────────────────────────────────

interface PostRow {
  _id: string;
  author: Brief | null;
  text: string;
  media: { url: string; type: string }[];
  likeCount: number;
  commentCount: number;
  status: string;
  createdAt: string;
}

export function FeedModerationPage() {
  const [status, setStatus] = useState<string | undefined>('active');
  const setPost = (id: string, s: string) =>
    send('post', `/admin/feed/${id}/status`, { status: s });
  return (
    <>
      <PageHeader title="Feed moderation" subtitle="Review, hide or remove posts" />
      <ServerTable<PostRow>
        queryKey="feed"
        url="/admin/feed"
        filters={{ status }}
        rowKey="_id"
        toolbar={
          <Select
            allowClear
            placeholder="Status"
            value={status}
            onChange={setStatus}
            style={{ width: 130 }}
            options={['active', 'hidden', 'removed'].map((s) => ({ value: s, label: s }))}
          />
        }
        columns={[
          { title: 'Author', key: 'author', render: (_, p) => <UserCell user={p.author} /> },
          {
            title: 'Post',
            key: 'post',
            render: (_, p) => (
              <Space orientation="vertical" size={4} style={{ maxWidth: 'min(420px, 70vw)' }}>
                <Typography.Paragraph
                  ellipsis={{ rows: 3, expandable: true }}
                  style={{ margin: 0 }}
                >
                  {p.text}
                </Typography.Paragraph>
                {p.media.length > 0 && (
                  <Image.PreviewGroup>
                    <Space size={4}>
                      {p.media
                        .filter((m) => m.type === 'image')
                        .slice(0, 4)
                        .map((m) => (
                          <Image
                            key={m.url}
                            src={m.url}
                            width={56}
                            height={56}
                            style={{ objectFit: 'cover', borderRadius: 6 }}
                          />
                        ))}
                    </Space>
                  </Image.PreviewGroup>
                )}
              </Space>
            ),
          },
          {
            title: 'Engagement',
            key: 'eng',
            render: (_, p) => `❤ ${num(p.likeCount)} · 💬 ${num(p.commentCount)}`,
          },
          { title: 'Status', dataIndex: 'status', render: (s: string) => <StatusTag status={s} /> },
          { title: 'Posted', dataIndex: 'createdAt', render: ago },
          {
            title: '',
            key: 'a',
            render: (_, p) => (
              <Space>
                {p.status !== 'active' && (
                  <ActionButton
                    label="Restore"
                    run={() => setPost(p._id, 'active')}
                    invalidate={[['feed']]}
                  />
                )}
                {p.status === 'active' && (
                  <ActionButton
                    label="Hide"
                    run={() => setPost(p._id, 'hidden')}
                    invalidate={[['feed']]}
                  />
                )}
                {p.status !== 'removed' && (
                  <ActionButton
                    danger
                    label="Remove"
                    confirm="Remove this post?"
                    run={() => setPost(p._id, 'removed')}
                    invalidate={[['feed']]}
                  />
                )}
              </Space>
            ),
          },
        ]}
      />
    </>
  );
}

// ── Device bans ─────────────────────────────────────────────────────────────────

const WALK_KIND: Record<DeviceCascadeRow['kind'], string> = {
  user: 'Ban with devices',
  device: 'Device block',
  auto: 'Automatic (banned account on a new phone)',
  auto_flagged: 'Automatic, needs review (staff on the phone)',
};

const WALK_STATUS_COLOR: Record<DeviceCascadeStatus, string> = {
  running: 'blue',
  queued: 'blue',
  completed: 'green',
  truncated: 'orange',
  flagged_for_review: 'gold',
  reverted: 'default',
};

export function DeviceBansPage() {
  return (
    <>
      <PageHeader
        title="Device bans"
        subtitle="A blocked phone can't use the app on any account, nor make new ones. Walks follow an account's phones to the other accounts on them."
      />
      <Tabs
        items={[
          { key: 'devices', label: 'Devices', children: <DevicesTab /> },
          { key: 'walks', label: 'Walks', children: <WalksTab /> },
        ]}
      />
    </>
  );
}

function DevicesTab() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<'blocked' | 'all'>('blocked');
  const [drawer, setDrawer] = useState<string | null>(null);
  return (
    <>
      <ServerTable<AdminDevice>
        queryKey="devices"
        url="/admin/devices"
        filters={{ q: q.trim() || undefined, status }}
        rowKey="deviceKey"
        toolbar={
          <FilterBar>
            <Input.Search
              allowClear
              placeholder="User ID, uid, or device key (dk_…)"
              style={{ width: 300 }}
              onSearch={setQ}
            />
            <Segmented
              value={status}
              onChange={(v) => setStatus(v as 'blocked' | 'all')}
              options={[
                { value: 'blocked', label: 'Blocked only' },
                { value: 'all', label: 'All devices' },
              ]}
            />
          </FilterBar>
        }
        columns={[
          { title: 'Device', key: 'device', render: (_, d) => <DeviceCell device={d} /> },
          { title: 'Status', key: 'ban', render: (_, d) => <DeviceBanTag ban={d.ban} /> },
          {
            title: 'Accounts',
            dataIndex: 'accountCount',
            render: (n: number, d) => (
              <Button size="small" type="link" onClick={() => setDrawer(d.deviceKey)}>
                {num(n)}
              </Button>
            ),
          },
          {
            title: 'Blocked',
            key: 'at',
            render: (_, d) => (d.ban ? dateTime(d.ban.at) : '—'),
          },
          { title: 'Last seen', dataIndex: 'lastSeenAt', render: ago },
          {
            title: '',
            key: 'a',
            render: (_, d) => <DeviceActions device={d} invalidate={[['device', d.deviceKey]]} />,
          },
        ]}
      />
      <DeviceDrawer deviceKey={drawer} onClose={() => setDrawer(null)} />
    </>
  );
}

interface DeviceDetail {
  device: AdminDevice;
  ban: AdminDevice['ban'];
  history: (NonNullable<AdminDevice['ban']> & {
    open: boolean;
    by: string | null;
    liftedAt: string | null;
    liftedBy: string | null;
    liftReason: string | null;
  })[];
  accounts: DeviceAccount[];
  truncated: boolean;
}

function DeviceDrawer({ deviceKey, onClose }: { deviceKey: string | null; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['device', deviceKey],
    queryFn: () => get<DeviceDetail>(`/admin/devices/${deviceKey}`),
    enabled: !!deviceKey,
  });
  const d = q.data;
  return (
    <Drawer open={!!deviceKey} onClose={onClose} title="Device" size="large">
      {q.error && <Alert type="error" showIcon message={(q.error as Error).message} />}
      {d && (
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <DeviceCell device={d.device} />
          <Space>
            <DeviceBanTag ban={d.ban} />
            <DeviceActions device={d.device} invalidate={[['device', deviceKey]]} />
          </Space>
          {d.ban && <Typography.Text>Reason: {d.ban.reason}</Typography.Text>}
          <Typography.Title level={5} style={{ margin: 0 }}>
            Accounts on this device{d.truncated ? ' (newest 200)' : ''}
          </Typography.Title>
          <Table<DeviceAccount>
            size="small"
            rowKey="uid"
            pagination={false}
            dataSource={d.accounts}
            columns={[
              {
                title: 'Account',
                key: 'u',
                render: (_, a) => <UserCell user={a.user} fallbackId={a.uid} />,
              },
              {
                title: 'Status',
                key: 's',
                render: (_, a) => (
                  <Space size={4} wrap>
                    <StatusTag status={a.status} />
                    {a.ban?.source === 'device_cascade' && <Tag>by a walk</Tag>}
                    {a.isStaff && <Tag color="purple">staff</Tag>}
                    {a.isPlatformModerator && <Tag color="blue">moderator</Tag>}
                  </Space>
                ),
              },
              { title: 'Last seen here', dataIndex: 'lastSeenAt', render: ago },
            ]}
          />
          {d.history.length > 0 && (
            <>
              <Typography.Title level={5} style={{ margin: 0 }}>
                Blocks
              </Typography.Title>
              <Table
                size="small"
                rowKey={(h) => `${h.at}:${h.cascadeId}`}
                pagination={false}
                dataSource={d.history}
                columns={[
                  { title: 'Blocked', dataIndex: 'at', render: dateTime },
                  { title: 'Reason', dataIndex: 'reason' },
                  {
                    title: 'Until',
                    dataIndex: 'until',
                    render: (u: string | null) => (u ? dateTime(u) : 'Permanent'),
                  },
                  {
                    title: 'Lifted',
                    key: 'l',
                    render: (_, h) =>
                      h.open ? '—' : `${dateTime(h.liftedAt)} · ${h.liftReason ?? ''}`,
                  },
                ]}
              />
            </>
          )}
        </Space>
      )}
    </Drawer>
  );
}

function WalksTab() {
  const { can } = useAuth();
  const { modal } = AntApp.useApp();
  const qc = useQueryClient();
  const [status, setStatus] = useState<DeviceCascadeStatus | undefined>();
  const [revert, setRevert] = useState<DeviceCascadeRow | null>(null);
  const list = useInfiniteQuery({
    queryKey: ['device-cascades', status],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      get<{ items: DeviceCascadeRow[]; nextCursor: string | null }>('/admin/device-cascades', {
        limit: 50,
        cursor: pageParam,
        status,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const resume = useMutation({
    mutationFn: (id: string) =>
      send<DeviceBanSummary>('post', `/admin/device-cascades/${id}/resume`),
    onSuccess: async (summary) => {
      modal.info({ title: 'Resumed', width: 600, content: <DeviceBanPreview summary={summary} /> });
      await qc.invalidateQueries({ queryKey: ['device-cascades'] });
      await qc.invalidateQueries({ queryKey: ['devices'] });
    },
    onError: (e: Error) => modal.error({ title: 'Could not resume', content: e.message }),
  });
  return (
    <>
      <Card variant="borderless" styles={{ body: { padding: 0 } }}>
        <div className="bb-table-toolbar" style={{ padding: 12 }}>
          <Select
            allowClear
            placeholder="Any status"
            style={{ width: 220 }}
            value={status}
            onChange={setStatus}
            options={(Object.keys(WALK_STATUS_COLOR) as DeviceCascadeStatus[]).map((s) => ({
              value: s,
              label: s.replace(/_/g, ' '),
            }))}
          />
        </div>
        {list.error && (
          <Alert
            type="error"
            showIcon
            message={(list.error as Error).message}
            style={{ margin: 16 }}
          />
        )}
        <Table<DeviceCascadeRow>
          rowKey="id"
          loading={list.isFetching}
          dataSource={rows}
          pagination={false}
          scroll={{ x: 'max-content' }}
          columns={[
            { title: 'Started', dataIndex: 'startedAt', render: dateTime },
            {
              title: 'Kind',
              dataIndex: 'kind',
              render: (k: DeviceCascadeRow['kind']) => WALK_KIND[k],
            },
            {
              title: 'From',
              key: 'from',
              render: (_, w) =>
                w.rootKind === 'user' || w.root ? (
                  <UserCell user={w.root} fallbackId={w.rootId} />
                ) : (
                  <Typography.Text code>{w.rootId.slice(0, 12)}</Typography.Text>
                ),
            },
            {
              title: 'By',
              key: 'by',
              render: (_, w) =>
                w.actorId ? <UserCell user={w.actor} fallbackId={w.actorId} /> : 'System',
            },
            { title: 'Reason', dataIndex: 'reason', ellipsis: true },
            { title: 'Accounts', dataIndex: 'accountsBanned', render: num },
            { title: 'Devices', dataIndex: 'devicesBanned', render: num },
            { title: 'Skipped', dataIndex: 'skipped', render: num },
            {
              title: 'Until',
              dataIndex: 'until',
              render: (u: string | null) => (u ? dateTime(u) : 'Permanent'),
            },
            {
              title: 'Status',
              key: 'status',
              render: (_, w) => (
                <Tooltip title={w.revertReason ?? w.truncationReason?.replace(/_/g, ' ')}>
                  <Tag color={WALK_STATUS_COLOR[w.status]}>{w.status.replace(/_/g, ' ')}</Tag>
                </Tooltip>
              ),
            },
            {
              title: '',
              key: 'a',
              render: (_, w) => (
                <Space size={4}>
                  {w.status === 'truncated' && can('devices.ban') && (
                    <Button
                      size="small"
                      loading={resume.isPending && resume.variables === w.id}
                      onClick={() => resume.mutate(w.id)}
                    >
                      Resume
                    </Button>
                  )}
                  {(w.status === 'completed' || w.status === 'truncated') &&
                    can('devices.ban') &&
                    can('users.moderate') && (
                      <Button size="small" danger onClick={() => setRevert(w)}>
                        Revert
                      </Button>
                    )}
                </Space>
              ),
            },
          ]}
        />
        {list.hasNextPage && (
          <div style={{ padding: 12, textAlign: 'center' }}>
            <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              Load more
            </Button>
          </div>
        )}
      </Card>
      <FormModal<{ reason: string }>
        open={!!revert}
        title="Revert walk"
        okText="Revert"
        onClose={() => setRevert(null)}
        invalidate={[['device-cascades'], ['devices'], ['users']]}
        submit={(v) => send('post', `/admin/device-cascades/${revert!.id}/revert`, v)}
      >
        {() => (
          <>
            <Typography.Paragraph type="secondary">
              Unbans the {revert?.accountsBanned} account(s) this walk banned (unless banned again
              since) and lifts its {revert?.devicesBanned} device block(s).
            </Typography.Paragraph>
            <Form.Item name="reason" label="Reason" rules={[{ required: true, min: 3 }]}>
              <Input maxLength={300} />
            </Form.Item>
          </>
        )}
      </FormModal>
    </>
  );
}

// ── PK battles ──────────────────────────────────────────────────────────────────

export function PkBattlesPage() {
  const { can } = useAuth();
  const [status, setStatus] = useState<string | undefined>();
  return (
    <>
      <PageHeader title="PK battles" subtitle="Host-vs-host gift battles" />
      <ServerTable<PkBattle>
        queryKey="pk"
        url="/admin/pk"
        filters={{ status }}
        rowKey="id"
        toolbar={
          <Select
            allowClear
            placeholder="Status"
            value={status}
            onChange={setStatus}
            style={{ width: 140 }}
            options={['pending', 'active', 'ended', 'rejected', 'cancelled', 'expired'].map(
              (s) => ({ value: s, label: s }),
            )}
          />
        }
        columns={[
          {
            title: 'Battle',
            key: 'hosts',
            render: (_, b) => (
              <Space>
                {b.hosts.map((h, i) => (
                  <Space key={h.uid}>
                    {i === 1 && <Typography.Text type="secondary">vs</Typography.Text>}
                    <Typography.Text
                      strong
                      style={{ color: b.winnerUid === h.uid ? '#B8860B' : undefined }}
                    >
                      {b.winnerUid === h.uid ? '👑 ' : ''}
                      {h.displayName}
                    </Typography.Text>
                    <Tag>{diamonds(h.score)}</Tag>
                    {b.maxRounds > 1 && (
                      <Typography.Text type="secondary">{h.roundsWon} rounds</Typography.Text>
                    )}
                  </Space>
                ))}
              </Space>
            ),
          },
          { title: 'Status', dataIndex: 'status', render: (s: string) => <StatusTag status={s} /> },
          {
            title: 'Rounds',
            key: 'rounds',
            render: (_, b) =>
              `${b.status === 'pending' ? 0 : b.round}/${b.maxRounds} × ${Math.round(b.durationSec / 60)} min`,
          },
          {
            title: 'Result',
            key: 'res',
            render: (_, b) =>
              b.status === 'ended' ? (
                <Space>
                  {b.isDraw ? 'Draw' : 'Decided'}
                  {b.endReason && <StatusTag status={b.endReason} />}
                </Space>
              ) : (
                '—'
              ),
          },
          { title: 'Started', dataIndex: 'startedAt', render: dateTime },
          {
            title: '',
            key: 'a',
            render: (_, b) =>
              b.status === 'active' &&
              can('live.moderate') && (
                <ActionButton
                  danger
                  label="End"
                  confirm="End this PK now?"
                  run={() => send('post', `/admin/pk/${b.id}/end`)}
                  invalidate={[['pk']]}
                />
              ),
          },
        ]}
      />
    </>
  );
}

// ── Platform moderators ──────────────────────────────────────────────────────────

interface PlatformModeratorRow {
  user: Brief;
  since: string;
  by: string;
  status: string;
}

/**
 * App users trusted to moderate from the app: the Moderation panel (ban users and devices,
 * lift live bans) and moderator powers in every live room. The role gives no dashboard access.
 */
export function PlatformModeratorsPage() {
  const { can } = useAuth();
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [user, setUser] = useState('');
  const list = useInfiniteQuery({
    queryKey: ['platform-moderators'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      get<{ items: PlatformModeratorRow[]; nextCursor: string | null }>(
        '/admin/platform-moderators',
        { limit: 50, cursor: pageParam },
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const add = useMutation({
    mutationFn: (id: string) => send('post', '/admin/platform-moderators', { user: id }),
    onSuccess: () => {
      message.success('Platform moderator added');
      setUser('');
      void qc.invalidateQueries({ queryKey: ['platform-moderators'] });
    },
    onError: (e: Error) => message.error(e.message),
  });
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader
        title="Platform moderators"
        subtitle="App users who moderate from the app. Stealth and self-stage live in Settings → Platform moderators."
      />
      {can('moderators.manage') && (
        <Space.Compact style={{ width: '100%', maxWidth: 480, marginBottom: 16 }}>
          <Input
            placeholder="Short ID or uid"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            onPressEnter={() => user.trim() && add.mutate(user.trim())}
          />
          <Button
            type="primary"
            icon={<PlusOutlined />}
            loading={add.isPending}
            disabled={!user.trim()}
            onClick={() => add.mutate(user.trim())}
          >
            Add
          </Button>
        </Space.Compact>
      )}
      {list.error && <Alert type="error" message={(list.error as Error).message} />}
      <Table<PlatformModeratorRow>
        rowKey={(r) => r.user.id}
        size="small"
        scroll={{ x: 'max-content' }}
        loading={list.isLoading}
        dataSource={rows}
        pagination={false}
        locale={{ emptyText: 'No platform moderators yet' }}
        columns={[
          { title: 'User', render: (_, r) => <UserCell user={r.user} /> },
          { title: 'Status', render: (_, r) => <StatusTag status={r.status} /> },
          { title: 'Since', render: (_, r) => dateTime(r.since) },
          {
            title: 'Granted by',
            render: (_, r) => <Typography.Text code>{r.by}</Typography.Text>,
          },
          ...(can('moderators.manage')
            ? [
                {
                  title: '',
                  width: 110,
                  render: (_: unknown, r: PlatformModeratorRow) => (
                    <ActionButton
                      label="Remove"
                      danger
                      confirm={`Remove ${r.user.displayName ?? r.user.id}'s moderation powers? Any live they watch hidden is closed for them.`}
                      run={() =>
                        send(
                          'post',
                          `/admin/users/${encodeURIComponent(r.user.id)}/platform-moderator`,
                          { enabled: false },
                        )
                      }
                      invalidate={[['platform-moderators']]}
                      success="Removed"
                    />
                  ),
                },
              ]
            : []),
        ]}
      />
      {list.hasNextPage && (
        <Button
          style={{ marginTop: 12 }}
          loading={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          Load more
        </Button>
      )}
    </>
  );
}
