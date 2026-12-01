import { useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { StopOutlined, UnlockOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import type { AdminDevice, DeviceBanInfo, DeviceBanSummary } from '@bigboss/shared';
import { get, send, useIntentKey } from '../lib/api';
import { dateTime } from '../lib/format';
import { useAuth } from '../auth/useAuth';
import { UserCell } from './common';

/** Ban lengths offered everywhere a ban is made; null = until lifted. */
export const BAN_DAYS = [
  { value: 1, label: '1 day' },
  { value: 7, label: '7 days' },
  { value: 30, label: '30 days' },
  { value: 365, label: '1 year' },
  { value: null, label: 'Permanent' },
] as const;

const TRUNCATION: Record<string, string> = {
  max_users: 'it reached the most accounts one walk may ban',
  max_devices: 'it reached the most devices one walk may block',
  max_depth: 'it reached the most device hops one walk may follow',
};

const SOURCE: Record<DeviceBanInfo['source'], string> = {
  manual: 'Device blocked',
  cascade: 'Ban with devices',
  auto: 'Automatic (banned account on this phone)',
  legacy: 'Blocked before device keys',
};

/** What a walk did or would do. */
export function DeviceBanPreview({ summary }: { summary: DeviceBanSummary }) {
  const already = summary.alreadyBannedAccounts + summary.alreadyBannedDevices;
  return (
    <Alert
      type={summary.truncated ? 'warning' : 'info'}
      showIcon
      message={
        <>
          <b>{summary.accountsBanned}</b> account{summary.accountsBanned === 1 ? '' : 's'} banned
          and <b>{summary.devicesBanned}</b> device{summary.devicesBanned === 1 ? '' : 's'} blocked
        </>
      }
      description={
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          {already > 0 && (
            <span>{already} already banned or blocked: left exactly as they are.</span>
          )}
          {summary.depthReached > 0 && (
            <span>Reaches {summary.depthReached} device hop(s) out.</span>
          )}
          {summary.truncationReason && (
            <span>
              Stops early: {TRUNCATION[summary.truncationReason]}. Resume it under Device bans →
              Walks.
            </span>
          )}
          {summary.queued && <span>Still going in the background.</span>}
          {summary.accountsSkipped.length > 0 && (
            <div>
              <Typography.Text strong>
                Not banned ({summary.accountsSkipped.length}):
              </Typography.Text>
              {summary.accountsSkipped.slice(0, 10).map((s) => (
                <div key={s.uid} style={{ marginTop: 4 }}>
                  <Space size={8} wrap>
                    <UserCell user={s.user} fallbackId={s.uid} />
                    <Typography.Text type="secondary">{s.reason}</Typography.Text>
                  </Space>
                </div>
              ))}
            </div>
          )}
          {summary.devicesSkipped.length > 0 && (
            <div>
              <Typography.Text strong>
                Devices left alone ({summary.devicesSkipped.length}):
              </Typography.Text>
              {summary.devicesSkipped.slice(0, 10).map((s) => (
                <div key={s.deviceKey}>
                  <Typography.Text code>{s.deviceKey.slice(0, 12)}</Typography.Text> {s.reason}
                </div>
              ))}
            </div>
          )}
          {summary.warnings.slice(0, 3).map((w) => (
            <Typography.Text key={w} type="warning">
              {w}
            </Typography.Text>
          ))}
          {summary.failures.length > 0 && (
            <Typography.Text type="danger">
              {summary.failures.length} could not be handled: {summary.failures[0]!.reason}
            </Typography.Text>
          )}
        </Space>
      }
    />
  );
}

/** The result dialog after a walk ran. */
function useOutcome() {
  const { modal } = AntApp.useApp();
  return (summary: DeviceBanSummary) =>
    modal.info({
      title: summary.replayed ? 'Already done (same request)' : 'Done',
      width: 600,
      content: <DeviceBanPreview summary={summary} />,
    });
}

/**
 * Ban an account, optionally with every device it used (a walk): the preview shows who it
 * reaches before anything is done. One idempotency key per opening.
 */
export function BanModal({
  uid,
  open,
  onClose,
  invalidate,
}: {
  uid: string;
  open: boolean;
  onClose: () => void;
  invalidate: QueryKey[];
}) {
  const { can } = useAuth();
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const showOutcome = useOutcome();
  const [form] = Form.useForm<{ reason: string; days: number | null; banDevices: boolean }>();
  const key = useIntentKey(open);
  const days = Form.useWatch('days', form);
  const banDevices = Form.useWatch('banDevices', form) ?? false;
  const preview = useQuery({
    queryKey: ['device-ban-preview', 'user', uid, days ?? null],
    queryFn: () =>
      get<DeviceBanSummary>(`/admin/users/${uid}/device-ban-preview`, {
        days: days ?? undefined,
      }),
    enabled: open && banDevices,
  });
  const m = useMutation({
    mutationFn: (v: { reason: string; days: number | null; banDevices: boolean }) =>
      send<{ devices: DeviceBanSummary | null; replayed: boolean }>(
        'post',
        `/admin/users/${uid}/ban`,
        v,
        { 'Idempotency-Key': key },
      ),
    onSuccess: async (res) => {
      if (res.devices) showOutcome(res.devices);
      else message.success(res.replayed ? 'Already banned (same request)' : 'Banned');
      await Promise.all(
        [...invalidate, ['devices'], ['device-cascades']].map((k) =>
          qc.invalidateQueries({ queryKey: k }),
        ),
      );
      onClose();
    },
    onError: (err: Error) => message.error(err.message),
  });

  return (
    <Modal
      open={open}
      title="Ban user"
      width={banDevices ? 640 : 520}
      onCancel={onClose}
      destroyOnHidden
      okText={banDevices ? 'Ban and block devices' : 'Ban'}
      okButtonProps={{
        danger: true,
        loading: m.isPending,
        disabled: banDevices && !preview.data,
      }}
      onOk={() => form.validateFields().then((v) => m.mutate({ ...v, banDevices: !!v.banDevices }))}
    >
      <Form
        form={form}
        layout="vertical"
        preserve={false}
        initialValues={{ days: 7, banDevices: false }}
      >
        <Form.Item
          name="reason"
          label="Reason (shown to the user)"
          rules={[{ required: true, min: 3 }]}
        >
          <Input.TextArea rows={3} maxLength={300} showCount />
        </Form.Item>
        <Form.Item name="days" label="Duration">
          <Select options={BAN_DAYS.map((d) => ({ ...d }))} />
        </Form.Item>
        {can('devices.ban') && (
          <Form.Item
            name="banDevices"
            label="Also block every device this account has used"
            valuePropName="checked"
            extra="And ban the other accounts on those devices, and theirs, within the walk limits. Your own device and staff accounts are skipped. Blocks last as long as the ban, and unbanning this account lifts them."
          >
            <Switch />
          </Form.Item>
        )}
      </Form>
      {banDevices &&
        (preview.error ? (
          <Alert type="error" showIcon message={(preview.error as Error).message} />
        ) : preview.data ? (
          <DeviceBanPreview summary={preview.data} />
        ) : (
          <Alert type="info" message="Working out who this reaches…" />
        ))}
    </Modal>
  );
}

/** Block one device (and walk from it), with the preview always shown first. */
export function BlockDeviceModal({
  deviceKey,
  open,
  onClose,
  invalidate = [],
}: {
  deviceKey: string;
  open: boolean;
  onClose: () => void;
  invalidate?: QueryKey[];
}) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const showOutcome = useOutcome();
  const [form] = Form.useForm<{ reason: string; days: number | null }>();
  const key = useIntentKey(open);
  const days = Form.useWatch('days', form);
  const preview = useQuery({
    queryKey: ['device-ban-preview', 'device', deviceKey, days ?? null],
    queryFn: () =>
      get<DeviceBanSummary>(`/admin/devices/${deviceKey}/ban-preview`, {
        days: days ?? undefined,
      }),
    enabled: open,
  });
  const m = useMutation({
    mutationFn: (v: { reason: string; days: number | null }) =>
      send<DeviceBanSummary>('post', `/admin/devices/${deviceKey}/ban`, v, {
        'Idempotency-Key': key,
      }),
    onSuccess: async (res) => {
      showOutcome(res);
      await Promise.all(
        [...invalidate, ['devices'], ['device-cascades']].map((k) =>
          qc.invalidateQueries({ queryKey: k }),
        ),
      );
      onClose();
    },
    onError: (err: Error) => message.error(err.message),
  });
  return (
    <Modal
      open={open}
      title="Block device"
      width={640}
      onCancel={onClose}
      destroyOnHidden
      okText="Block and ban"
      okButtonProps={{ danger: true, loading: m.isPending, disabled: !preview.data }}
      onOk={() => form.validateFields().then((v) => m.mutate(v))}
    >
      <Form form={form} layout="vertical" preserve={false} initialValues={{ days: null }}>
        <Form.Item
          name="reason"
          label="Reason (shown to the user)"
          rules={[{ required: true, min: 3 }]}
        >
          <Input.TextArea rows={2} maxLength={300} showCount />
        </Form.Item>
        <Form.Item name="days" label="Duration">
          <Select options={BAN_DAYS.map((d) => ({ ...d }))} />
        </Form.Item>
      </Form>
      {preview.error ? (
        <Alert type="error" showIcon message={(preview.error as Error).message} />
      ) : preview.data ? (
        <DeviceBanPreview summary={preview.data} />
      ) : (
        <Alert type="info" message="Working out who this reaches…" />
      )}
    </Modal>
  );
}

/** Lift one device block (reason required). The accounts on it stay as they are. */
export function UnblockDeviceModal({
  deviceKey,
  open,
  onClose,
  invalidate = [],
}: {
  deviceKey: string;
  open: boolean;
  onClose: () => void;
  invalidate?: QueryKey[];
}) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ reason: string }>();
  const m = useMutation({
    mutationFn: (v: { reason: string }) => send('post', `/admin/devices/${deviceKey}/unban`, v),
    onSuccess: async () => {
      message.success('Device unblocked');
      await Promise.all(
        [...invalidate, ['devices']].map((k) => qc.invalidateQueries({ queryKey: k })),
      );
      onClose();
    },
    onError: (err: Error) => message.error(err.message),
  });
  return (
    <Modal
      open={open}
      title="Unblock device"
      onCancel={onClose}
      destroyOnHidden
      okText="Unblock"
      okButtonProps={{ loading: m.isPending }}
      onOk={() => form.validateFields().then((v) => m.mutate(v))}
    >
      <Typography.Paragraph type="secondary">
        This lifts the block on this phone only. Accounts banned with it stay banned: unban them, or
        revert the walk that banned them.
      </Typography.Paragraph>
      <Form form={form} layout="vertical" preserve={false}>
        <Form.Item name="reason" label="Reason" rules={[{ required: true, min: 3 }]}>
          <Input maxLength={300} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

/** Block / Unblock buttons for one device row. */
export function DeviceActions({
  device,
  invalidate = [],
}: {
  device: Pick<AdminDevice, 'deviceKey' | 'ban'>;
  invalidate?: QueryKey[];
}) {
  const { can } = useAuth();
  const [open, setOpen] = useState<'block' | 'unblock' | null>(null);
  if (!can('devices.ban')) return null;
  return (
    <>
      {device.ban ? (
        <Button size="small" icon={<UnlockOutlined />} onClick={() => setOpen('unblock')}>
          Unblock
        </Button>
      ) : (
        <Button size="small" danger icon={<StopOutlined />} onClick={() => setOpen('block')}>
          Block
        </Button>
      )}
      <BlockDeviceModal
        deviceKey={device.deviceKey}
        open={open === 'block'}
        onClose={() => setOpen(null)}
        invalidate={invalidate}
      />
      <UnblockDeviceModal
        deviceKey={device.deviceKey}
        open={open === 'unblock'}
        onClose={() => setOpen(null)}
        invalidate={invalidate}
      />
    </>
  );
}

/** Name, platform, emulator mark, versions and the copyable key. */
export function DeviceCell({ device }: { device: AdminDevice }) {
  return (
    <div style={{ lineHeight: 1.35 }}>
      <Space size={6} wrap>
        <Typography.Text strong>{device.name}</Typography.Text>
        {device.platform && <Tag>{device.platform}</Tag>}
        {device.isPhysicalDevice === false && <Tag color="orange">Emulator</Tag>}
      </Space>
      <br />
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {[
          device.osVersion && `OS ${device.osVersion}`,
          device.appVersion && `app ${device.appVersion}`,
        ]
          .filter(Boolean)
          .join(' · ')}
      </Typography.Text>{' '}
      <Typography.Text code copyable={{ text: device.deviceKey }} style={{ fontSize: 12 }}>
        {device.deviceKey.slice(0, 12)}
      </Typography.Text>
    </div>
  );
}

/** "Allowed", or the block with its reason and source on hover. */
export function DeviceBanTag({ ban }: { ban: DeviceBanInfo | null }) {
  if (!ban) return <Tag color="green">Allowed</Tag>;
  return (
    <Tooltip title={`${ban.reason} · ${SOURCE[ban.source]} · since ${dateTime(ban.at)}`}>
      <Tag color="red">
        {ban.until ? `Blocked until ${dateTime(ban.until)}` : 'Blocked (permanent)'}
      </Tag>
    </Tooltip>
  );
}
