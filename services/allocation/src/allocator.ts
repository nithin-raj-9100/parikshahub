import { createHash } from 'node:crypto';

export type Accessibility = 'none' | 'ground_floor' | 'scribe';
export type SeatType = 'general' | 'ground_floor' | 'scribe';

export interface CandidateInput {
  candidateId: string;
  applicationId: string;
  applicationNo: string;
  submittedAtUs: number;
  accessibility: Accessibility;
  scribe: boolean;
  preferences: string[];
}

export interface CapacityInput {
  centreId: string;
  districtId: string;
  shiftId: number;
  totalSeats: number;
  groundFloorSeats: number;
  scribeSeats: number;
}

export interface Assignment {
  candidateId: string;
  applicationId: string;
  centreId: string;
  districtId: string;
  shiftId: number;
  seatType: SeatType;
  outOfPreference: boolean;
}

export interface AllocationResult {
  assignments: Assignment[];
  unplaced: CandidateInput[];
  stats: {
    allocated: number;
    unplaced: number;
    outOfPreference: number;
    accessibilityUnmet: number;
    byShift: Record<string, number>;
    bySeatType: Record<string, number>;
    byDistrict: Record<string, number>;
  };
  checksum: string;
  inputHash: string;
  algorithmVersion: string;
}

export const ALGORITHM_VERSION = 'pariksha-allocation-v1';

interface Bucket {
  key: string;
  centreId: string;
  districtId: string;
  shiftId: number;
  total: number;
  used: number;
  remaining: { general: number; ground_floor: number; scribe: number };
}

interface HeapEntry {
  bucket: Bucket;
  type: SeatType;
}

class MinHeap<T> {
  private items: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    this.items.push(item);
    this.bubbleUp(this.items.length - 1);
  }

  pop(): T | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.bubbleDown(0);
    }
    return top;
  }

  private bubbleUp(index: number): void {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.compare(this.items[index], this.items[parent]) >= 0) break;
      [this.items[index], this.items[parent]] = [this.items[parent], this.items[index]];
      index = parent;
    }
  }

  private bubbleDown(index: number): void {
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let best = index;
      if (left < this.items.length && this.compare(this.items[left], this.items[best]) < 0) {
        best = left;
      }
      if (right < this.items.length && this.compare(this.items[right], this.items[best]) < 0) {
        best = right;
      }
      if (best === index) break;
      [this.items[index], this.items[best]] = [this.items[best], this.items[index]];
      index = best;
    }
  }
}

function compareEntries(a: HeapEntry, b: HeapEntry): number {
  const left = a.bucket.used * b.bucket.total;
  const right = b.bucket.used * a.bucket.total;
  if (left !== right) return left - right;
  const remainingA = a.bucket.remaining[a.type];
  const remainingB = b.bucket.remaining[b.type];
  if (remainingA !== remainingB) return remainingB - remainingA;
  if (a.bucket.centreId !== b.bucket.centreId) {
    return a.bucket.centreId < b.bucket.centreId ? -1 : 1;
  }
  return a.bucket.shiftId - b.bucket.shiftId;
}

type DistrictHeaps = Record<SeatType, MinHeap<HeapEntry>>;

function buildHeaps(capacities: CapacityInput[]): Map<string, DistrictHeaps> {
  const buckets = new Map<string, Bucket>();
  for (const capacity of capacities) {
    const key = `${capacity.centreId}:${capacity.shiftId}`;
    const groundFloor = Math.max(0, Math.min(capacity.groundFloorSeats, capacity.totalSeats));
    const scribe = Math.max(0, Math.min(capacity.scribeSeats, groundFloor));
    const bucket: Bucket = {
      key,
      centreId: capacity.centreId,
      districtId: capacity.districtId,
      shiftId: capacity.shiftId,
      total: capacity.totalSeats,
      used: 0,
      remaining: {
        general: Math.max(0, capacity.totalSeats - groundFloor),
        ground_floor: Math.max(0, groundFloor - scribe),
        scribe,
      },
    };
    buckets.set(key, bucket);
  }

  const heaps = new Map<string, DistrictHeaps>();
  for (const bucket of buckets.values()) {
    let district = heaps.get(bucket.districtId);
    if (!district) {
      district = {
        general: new MinHeap(compareEntries),
        ground_floor: new MinHeap(compareEntries),
        scribe: new MinHeap(compareEntries),
      };
      heaps.set(bucket.districtId, district);
    }
    for (const type of ['general', 'ground_floor', 'scribe'] as SeatType[]) {
      if (bucket.remaining[type] > 0) district[type].push({ bucket, type });
    }
  }
  return heaps;
}

function takeSlot(
  heaps: Map<string, DistrictHeaps>,
  districtId: string,
  type: SeatType
): Bucket | null {
  const district = heaps.get(districtId);
  if (!district) return null;
  const heap = district[type];
  for (;;) {
    const entry = heap.pop();
    if (!entry) return null;
    if (entry.bucket.remaining[type] <= 0) continue;
    return entry.bucket;
  }
}

function releaseSlot(heaps: Map<string, DistrictHeaps>, bucket: Bucket, type: SeatType): void {
  bucket.used += 1;
  bucket.remaining[type] -= 1;
  if (bucket.remaining[type] > 0) {
    heaps.get(bucket.districtId)![type].push({ bucket, type });
  }
}

function priorityCompare(a: CandidateInput, b: CandidateInput): number {
  if (a.submittedAtUs !== b.submittedAtUs) return a.submittedAtUs - b.submittedAtUs;
  if (a.applicationNo !== b.applicationNo) return a.applicationNo < b.applicationNo ? -1 : 1;
  return a.candidateId < b.candidateId ? -1 : 1;
}

function requiredType(candidate: CandidateInput): SeatType {
  if (candidate.scribe || candidate.accessibility === 'scribe') return 'scribe';
  if (candidate.accessibility === 'ground_floor') return 'ground_floor';
  return 'general';
}

function assign(
  candidate: CandidateInput,
  heaps: Map<string, DistrictHeaps>,
  assignments: Assignment[],
  outOfPreference: boolean,
  allowAnyDistrict = false
): boolean {
  const type = requiredType(candidate);
  const districts = allowAnyDistrict
    ? [...candidate.preferences, ...[...heaps.keys()].sort().filter((d) => !candidate.preferences.includes(d))]
    : candidate.preferences;
  for (const district of districts) {
    const bucket = takeSlot(heaps, district, type);
    if (!bucket) continue;
    releaseSlot(heaps, bucket, type);
    assignments.push({
      candidateId: candidate.candidateId,
      applicationId: candidate.applicationId,
      centreId: bucket.centreId,
      districtId: bucket.districtId,
      shiftId: bucket.shiftId,
      seatType: type,
      outOfPreference: outOfPreference || !candidate.preferences.includes(district),
    });
    return true;
  }
  return false;
}

export function allocate(
  candidates: CandidateInput[],
  capacities: CapacityInput[]
): AllocationResult {
  const heaps = buildHeaps(capacities);
  const assignments: Assignment[] = [];
  const unplaced: CandidateInput[] = [];
  const sorted = [...candidates].sort(priorityCompare);

  const passes: Array<{ type: SeatType; filter: (c: CandidateInput) => boolean }> = [
    { type: 'scribe', filter: (c) => requiredType(c) === 'scribe' },
    { type: 'ground_floor', filter: (c) => requiredType(c) === 'ground_floor' },
    { type: 'general', filter: (c) => requiredType(c) === 'general' },
  ];

  for (const pass of passes) {
    for (const candidate of sorted) {
      if (!pass.filter(candidate)) continue;
      if (!assign(candidate, heaps, assignments, false)) unplaced.push(candidate);
    }
  }

  const stillUnplaced: CandidateInput[] = [];
  for (const candidate of unplaced) {
    if (!assign(candidate, heaps, assignments, true, true)) stillUnplaced.push(candidate);
  }

  const byShift: Record<string, number> = {};
  const bySeatType: Record<string, number> = {};
  const byDistrict: Record<string, number> = {};
  for (const assignment of assignments) {
    byShift[String(assignment.shiftId)] = (byShift[String(assignment.shiftId)] ?? 0) + 1;
    bySeatType[assignment.seatType] = (bySeatType[assignment.seatType] ?? 0) + 1;
    byDistrict[assignment.districtId] = (byDistrict[assignment.districtId] ?? 0) + 1;
  }

  const checksumHash = createHash('sha256');
  const sortedAssignments = [...assignments].sort((a, b) =>
    a.candidateId < b.candidateId ? -1 : 1
  );
  for (const a of sortedAssignments) {
    checksumHash.update(`${a.candidateId},${a.centreId},${a.shiftId},${a.seatType}\n`);
  }

  const inputHash = createHash('sha256');
  inputHash.update(ALGORITHM_VERSION + '\n');
  for (const c of sorted) {
    inputHash.update(
      `${c.candidateId}|${c.applicationNo}|${c.submittedAtUs}|${c.accessibility}|${c.preferences.join(',')}\n`
    );
  }
  const sortedCapacities = [...capacities].sort((a, b) =>
    a.centreId === b.centreId ? a.shiftId - b.shiftId : a.centreId < b.centreId ? -1 : 1
  );
  for (const c of sortedCapacities) {
    inputHash.update(
      `${c.centreId}|${c.shiftId}|${c.totalSeats}|${c.groundFloorSeats}|${c.scribeSeats}\n`
    );
  }

  const accessibilityUnmet = stillUnplaced.filter(
    (c) => requiredType(c) !== 'general'
  ).length;

  return {
    assignments,
    unplaced: stillUnplaced,
    stats: {
      allocated: assignments.length,
      unplaced: stillUnplaced.length,
      outOfPreference: assignments.filter((a) => a.outOfPreference).length,
      accessibilityUnmet,
      byShift,
      bySeatType,
      byDistrict,
    },
    checksum: checksumHash.digest('hex'),
    inputHash: inputHash.digest('hex'),
    algorithmVersion: ALGORITHM_VERSION,
  };
}
