import { useId, useState } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { usePhone } from "../../lib/useMediaQuery";
// A page's filter fields. Wider screens show them in the filter bar as
// before; a phone folds them behind one Filters button (with the number of
// filters in use) so the leads start on the first screen.
export default function MobileFilters({ count = 0, children }) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!phone) return children;
  return (
    <>
      <button
        type="button"
        className={
          open ? "mobile-filters-toggle open" : "mobile-filters-toggle"
        }
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersHorizontal size={17} aria-hidden="true" />
        <span>Filters</span>
        {count > 0 && (
          <span className="mobile-filters-count" aria-label={`${count} in use`}>
            {count}
          </span>
        )}
        <ChevronDown
          size={16}
          className="mobile-filters-caret"
          aria-hidden="true"
        />
      </button>
      <div id={id} className="mobile-filters-body" hidden={!open}>
        {children}
      </div>
    </>
  );
}
