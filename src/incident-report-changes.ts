import type { SupabaseClient } from '@supabase/supabase-js'
import { checked } from './backend.ts'
import type { Incident } from './backend.ts'
import { discardIncidentPhoto, photoRequest, uploadIncidentPhoto } from './incident-photo-backend.ts'
import { photoBucket } from './incident-photo-files.ts'
import { localDateTime } from './reports.ts'
import type { ReportDraft } from './reports.ts'

export type EditPhoto = { file: File; uploadId: string; path?: string }

export function editDraft(report: Incident): ReportDraft {
  return {
    label: report.label, occurredAt: localDateTime(new Date(report.occurredAt)), incidentType: report.incidentType,
    severity: report.severity, appearance: report.appearance, description: report.description,
  }
}

export async function editIncident(
  client: SupabaseClient, venueId: string, report: Incident, draft: ReportDraft,
  operationId: string, photo: EditPhoto | null, removePhoto: boolean,
  progress: (stage: string) => void, signal?: AbortSignal,
) {
  const ref = { p_venue_id: venueId, p_report_id: report.id, p_revision: report.revision }
  try {
    if (photo && !photo.path) {
      photo.path = await uploadIncidentPhoto(client, () => client.rpc('prepare_incident_edit_photo', {
        ...photoRequest(venueId, report.id, photo.uploadId), p_revision: report.revision,
      }).single(), photo.file, progress, signal)
    }
    signal?.throwIfAborted()
    progress('Saving changes…')
    const retiredPath = checked<string | null>(await client.rpc('edit_incident_report', {
      ...ref, p_operation_id: operationId, p_label: draft.label,
      p_occurred_at: draft.occurredAt === editDraft(report).occurredAt ? report.occurredAt : new Date(draft.occurredAt).toISOString(),
      p_incident_type: draft.incidentType, p_severity: draft.severity, p_appearance: draft.appearance,
      p_description: draft.description, p_photo_action: photo ? 'replace' : removePhoto ? 'remove' : 'keep',
      p_photo_path: photo?.path ?? null,
    }))
    if (retiredPath) {
      // The RPC has committed. A failed deletion remains eligible for Storage maintenance.
      void client.storage.from(photoBucket).remove([retiredPath]).catch(() => {})
    }
  } finally {
    if (photo && signal?.aborted) {
      // Also runs if the form closed while its reservation request was in flight.
      void discardIncidentPhoto(client, venueId, report.id, photo.uploadId).catch(() => {})
    }
  }
}

export async function withdrawIncident(client: SupabaseClient, venueId: string, report: Incident, operationId: string, reason: string) {
  checked(await client.rpc('withdraw_incident_report', {
    p_venue_id: venueId, p_report_id: report.id, p_revision: report.revision,
    p_operation_id: operationId, p_reason: reason,
  }))
}
