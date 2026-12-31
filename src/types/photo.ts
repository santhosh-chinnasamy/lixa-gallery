export type { CullFlag, PhotoCullState } from '../lib/cull';
export type { GroupingMode } from '../lib/photoGroups';

export type ColorLabel = 'red' | 'yellow' | 'green' | 'blue' | 'purple';

export interface PhotoMarks {
  path: string;
  rating: number;
  label?: ColorLabel | null;
}

export interface ExifInfo {
  camera?: string;
  lens?: string;
  focal_length?: string;
  aperture?: string;
  shutter?: string;
  iso?: number;
  date?: string;
  captured_at?: number;
  captured_subsec?: number;
  width?: number;
  height?: number;
  orientation?: string;
  exposure_bias_ev?: number;
}

export interface PhotoHash {
  path: string;
  dhash: string;
}

export interface PhotoMetadata {
  metadata: FileMetadata;
  thumbnail_path: string;
  path: string;
  sidecar_path?: string;
  sidecar_size?: number;
  preview_path?: string;
  exif?: ExifInfo;
  is_raw?: boolean;
  unreadable_reason?: string | null;
}

/** Return value of `scan_folder`. */
export interface FolderScanResult {
  generation: number;
  photos: PhotoMetadata[];
}

/** Payload for the `photos-updated` event. */
export interface PhotosUpdatedEvent {
  generation: number;
  photos: PhotoMetadata[];
}

export interface FileMetadata {
  name: string;
  modified: number;
  created: number;
  size: number;
}

export interface FavouriteFolderGroup {
  folder_path: string;
  folder_name: string;
  count: number;
  photos: PhotoMetadata[];
}

export interface Workspace {
  id: string;
  name: string;
  root_path: string;
  created_at: number;
  last_opened_at: number;
}

export type ExportPreset =
  | 'keep_folder_structure'
  | 'flat_folder'
  | 'subfolder_by_status';

export type ExportFileType =
  | 'raw_and_jpeg'
  | 'jpeg_only'
  | 'raw_only'
  | 'heic_only';

export interface ExportOptions {
  destination: string;
  mode: 'copy' | 'move';
  paths?: string[];
  preserve_folder_structure?: boolean;
  root_path?: string | null;
  preset?: ExportPreset | null;
  file_type?: ExportFileType;
  clear_flag_after_move?: boolean;
}

export interface ExportFailure {
  path: string;
  reason: string;
}

/**
 * Return value of `get_photo_histogram`.
 *
 * Bins are one entry per 8-bit value (`0..=255`) and the reported
 * `width`/`height` describe the downscaled buffer that was analyzed, not the
 * original file dimensions.
 */
export interface HistogramData {
  r: number[];
  g: number[];
  b: number[];
  luma: number[];
  sample_count: number;
  high_clip_pct: number;
  low_clip_pct: number;
  width: number;
  height: number;
}

export interface ExportReport {
  copied: number;
  renamed: number;
  skipped: number;
  failed: number;
  failures: ExportFailure[];
  cancelled: boolean;
  total: number;
  raw_count?: number;
  jpeg_count?: number;
  heic_count?: number;
  other_count?: number;
  by_folder?: Record<string, number>;
}

/** Where rejected photos go. Matches Rust `RejectDestination` (`snake_case`). */
export type RejectDestination = 'rejected_subfolder' | 'os_trash';

/** Dry-run summary returned by `estimate_move_rejects`. */
export interface MoveRejectsEstimate {
  reject_count: number;
  file_count: number;
  total_bytes: number;
  destination_path: string;
  folder_root: string;
}

/** Outcome returned by `move_rejects`. Counts are per file. */
export interface MoveRejectsReport {
  moved: number;
  renamed: number;
  skipped: number;
  failed: number;
  failures: ExportFailure[];
  total: number;
  destination_path: string;
  by_folder: Record<string, number>;
}
