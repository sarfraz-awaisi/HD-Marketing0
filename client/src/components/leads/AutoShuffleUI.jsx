import { useId } from "react";
// Layout pieces of the Auto Shuffle page (styles/auto-shuffle.css, scoped to
// .auto-shuffle-page). Presentation only: no state, no requests.

// A white card with a heading row (optional icon, subtitle and an action on
// the right). label names the section for assistive technology.
export function ShuffleCard({
  label,
  title,
  titleAs: Title = "h2",
  subtitle,
  icon: Icon,
  aside,
  className = "",
  children,
  ...rest
}) {
  const id = useId();
  return (
    <section
      className={`shuffle-card ${className}`}
      {...(label ? { "aria-label": label } : { "aria-labelledby": id })}
      {...rest}
    >
      {(title || aside) && (
        <header className="shuffle-card__head">
          {Icon && (
            <span className="shuffle-card__icon" aria-hidden="true">
              <Icon />
            </span>
          )}
          <div className="shuffle-card__titles">
            {title && <Title id={id}>{title}</Title>}
            {subtitle && <p>{subtitle}</p>}
          </div>
          {aside && <div className="shuffle-card__aside">{aside}</div>}
        </header>
      )}
      <div className="shuffle-card__body">{children}</div>
    </section>
  );
}

// A short message box. tone: info, warning, danger, success, neutral.
export function Callout({ tone = "info", icon: Icon, className = "", children, ...rest }) {
  return (
    <div className={`shuffle-callout is-${tone} ${className}`} {...rest}>
      {Icon && <Icon className="shuffle-callout__icon" aria-hidden="true" />}
      <div className="shuffle-callout__text">{children}</div>
    </div>
  );
}

// A number setting: label, input with its unit, and a hint that also states
// the accepted range. The browser's own min/max/required checks still apply.
export function NumberField({ name, label, hint, unit, min, max, value, onChange, disabled }) {
  const id = useId();
  return (
    <div className="shuffle-field">
      <label htmlFor={id}>{label}</label>
      <div className="shuffle-input">
        <input
          id={id}
          name={name}
          className="shuffle-input__control"
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          required
          value={value ?? ""}
          onChange={onChange}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
        />
        {unit && (
          <span className="shuffle-input__unit" aria-hidden="true">
            {unit}
          </span>
        )}
      </div>
      <p id={`${id}-hint`} className="shuffle-field__hint">
        {hint}{" "}
        <span className="shuffle-field__range">
          {min}–{max} {unit}
        </span>
      </p>
    </div>
  );
}

const modeText = {
  off: "Off",
  shadow: "Shadow Mode · dry run only",
  live: "Live · moves leads",
};
// The saved mode, as a quiet status indicator.
export function ModeBadge({ mode }) {
  return (
    <span className={`shuffle-mode-badge is-${mode}`}>
      <span className="shuffle-mode-badge__dot" aria-hidden="true" />
      <span className="visually-hidden">Current mode: </span>
      {modeText[mode] || mode}
    </span>
  );
}
