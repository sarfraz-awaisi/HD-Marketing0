import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

// The links stay the same for hours (server/src/services/photoLinks.js), so
// nothing here refreshes on a timer: that only downloaded the pictures again.
export function usePropertyPhotos(propertyId, { enabled = true } = {}) {
  return useQuery({
    queryKey: ["photos", propertyId],
    queryFn: ({ signal }) =>
      api(`/properties/${propertyId}/photos`, { signal }),
    enabled: !!propertyId && enabled,
    staleTime: 60000,
  });
}
