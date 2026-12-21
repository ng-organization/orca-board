import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { MobileDrawerTrigger } from "../shell/MobileDrawerTrigger.tsx";
import type { SafeJsxChildren } from "../shell/ShellDrawer.tsx";

export function MainStageSubpageFrame(props: {
  readonly locale: Locale;
  readonly title: LocalizedText;
  readonly subtitle?: LocalizedText | null;
  readonly headerAction?: ReactElement | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly hidden?: boolean;
  readonly children: SafeJsxChildren;
}): ReactElement {
  const { subtitle = null, headerAction = null } = props;
  const headerClass = headerAction !== null ? "detail-header detail-header--nowrap" : "detail-header";
  return (
    <section className="main-subpage-view" hidden={props.hidden === true}>
      <header className={headerClass}>
        <div className={headerAction !== null ? "flex min-w-0 flex-1 flex-nowrap items-center gap-1.5" : "detail-header-left"}>
          <MobileDrawerTrigger locale={props.locale} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="detail-title">{props.title}</h2>
            {subtitle !== null ? (
              <>
                <span aria-hidden="true" className="hidden">
                  {t(props.locale, "conversation.header_meta_separator")}
                </span>
                <p className="m-0 min-w-0 truncate text-caption leading-tight text-text-muted">
                  {subtitle}
                </p>
              </>
            ) : null}
          </div>
        </div>
        {headerAction}
      </header>
      {props.hidden === true ? null : (props.alertsNode ?? null)}
      <div className="main-subpage-scroll">{props.children}</div>
    </section>
  );
}
