import {
  TEST_DEVICE_ID_1,
  TEST_DEVICE_ID_2,
  TEST_PAIRING_SHORT_CODE,
  startFakeContractBackend,
  type FakeBackendHandle,
  type FakeBackendOptions,
} from "../testing/fake-backend.integration-helper.ts";

export { TEST_DEVICE_ID_1, TEST_DEVICE_ID_2, TEST_PAIRING_SHORT_CODE };

export type FakeSegment2BackendHandle = FakeBackendHandle;

export async function startFakeSegment2Backend(
  options?: FakeBackendOptions,
): Promise<FakeSegment2BackendHandle> {
  return startFakeContractBackend(options);
}
