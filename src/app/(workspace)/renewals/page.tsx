import Link from "next/link";
import { AutoForm } from "@/components/auto-form";
import { Options, PageIntro, Pill, riskTone } from "@/components/ui";
import { updateRenewalStage } from "@/lib/actions";
import { FORECASTS, RENEWAL_STAGES, isClosedRenewal } from "@/lib/constants";
import { formatDate, formatDays, formatMoney } from "@/lib/dates";
import { forecastMovement, listRenewals, quarterForecast } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default async function RenewalsPage({ searchParams }: { searchParams: Promise<{ view?: string; owner?: string }> }) {
  const params = await searchParams;
  const view = params.view === "list" ? "list" : params.view === "forecast" ? "forecast" : "board";
  const owner = params.owner ?? "";
  const renewals = listRenewals().filter((renewal) => !owner || renewal.customerOwnerId === owner);
  const week = forecastMovement(owner);
  const quarters = view === "forecast" ? quarterForecast(owner) : null;
  const linkFor = (next: "forecast" | "board" | "list") => {
    const query = new URLSearchParams();
    if (next !== "board") query.set("view", next);
    if (owner) query.set("owner", owner);
    const value = query.toString();
    return value ? `/renewals?${value}` : "/renewals";
  };
  const upcoming = renewals.filter(
    (renewal) => !isClosedRenewal(renewal.stage) && ["Overdue", "Next 30 days", "Next 90 days"].includes(renewal.renewalWindow),
  );

  return (
    <>
      <PageIntro
        title="Renewals"
        lede="Open Forecast for this quarter and the next. A date that moves out, a forecast that drops, or a deal with no update shows under Slipped."
      />
      <div className="view-switch">
        <Link className={view === "forecast" ? "active" : undefined} href={linkFor("forecast")}>
          Forecast
        </Link>
        <Link className={view === "board" ? "active" : undefined} href={linkFor("board")}>
          Board
        </Link>
        <Link className={view === "list" ? "active" : undefined} href={linkFor("list")}>
          Upcoming list
        </Link>
      </div>
      {owner ? (
        <p className="lede" style={{ marginTop: -6 }}>
          Showing one owner’s renewals. <Link href={view === "board" ? "/renewals" : `/renewals?view=${view}`}>Show the whole team</Link>
        </p>
      ) : null}
      {quarters ? (
        <>
          {quarters.quarters.map((quarter) => (
            <section className="card" key={quarter.key}>
              <h2>{quarter.label}</h2>
              <div className="stats">
                {quarter.totals.map((total) => (
                  <div className="stat" key={total.forecast}>
                    <span>{total.forecast}</span>
                    <strong>{formatMoney(total.amount)}</strong>
                    <small>
                      {total.count} {total.count === 1 ? "renewal" : "renewals"}
                    </small>
                  </div>
                ))}
              </div>
              {quarter.deals.length === 0 ? <p className="empty">No open renewals in this quarter.</p> : null}
              {quarter.deals.map((deal) => (
                <Link className="row-link" key={deal.id} href={`/customers/${deal.customerId}?tab=renewal`}>
                  <strong>{deal.customerName}</strong>
                  <span>
                    {deal.forecast}
                    {deal.decisionMaker ? ` · ${deal.decisionMaker}` : ""}
                    {deal.commercialStep ? ` · ${deal.commercialStep}` : ""}
                    {deal.closeBlocker ? ` · ${deal.closeBlocker}` : ""}
                  </span>
                  <span className="money">{formatMoney(deal.amount)}</span>
                </Link>
              ))}
            </section>
          ))}
          <section className="card">
            <h2>Slipped</h2>
            {quarters.slips.length === 0 ? <p className="empty">No renewal date moved out and no forecast dropped in the last 7 days.</p> : null}
            {quarters.slips.map((slip) => (
              <Link className="row-link" key={slip.id} href={`/customers/${slip.customerId}?tab=renewal`}>
                <strong>{slip.customerName}</strong>
                <span>
                  {slip.action}. {slip.detail}
                </span>
                <span>{formatDate(slip.at)}</span>
              </Link>
            ))}
            {quarters.quiet.length > 0 ? (
              <p className="muted">No update this week: {quarters.quiet.map((renewal) => renewal.customerName).join(", ")}.</p>
            ) : null}
          </section>
        </>
      ) : null}
      {view === "forecast" ? null : (
      <>
      <section className="stats">
        {FORECASTS.map((forecast) => {
          const open = renewals.filter((renewal) => !isClosedRenewal(renewal.stage) && renewal.forecast === forecast);
          const total = open.reduce((sum, renewal) => sum + renewal.amount, 0);
          return (
            <div className="stat" key={forecast}>
              <span>{forecast}</span>
              <strong>{formatMoney(total)}</strong>
              <small>
                {open.length} open {open.length === 1 ? "renewal" : "renewals"}
              </small>
            </div>
          );
        })}
      </section>
      <section className="card">
        <h2>This week</h2>
        {week.moves.length === 0 ? <p className="empty">No stage, forecast, or close-plan changes in the last 7 days.</p> : null}
        {week.moves.map((move) => (
          <Link className="row-link" key={move.id} href={`/customers/${move.customerId}?tab=renewal`}>
            <strong>{move.customerName}</strong>
            <span>
              {move.action}. {move.detail}
            </span>
            <span>{formatDate(move.at)}</span>
          </Link>
        ))}
        {week.quiet.length > 0 ? <p className="muted">Open deals with no update: {week.quiet.map((renewal) => renewal.customerName).join(", ")}.</p> : null}
      </section>
      {view === "board" ? (
        <div className="board">
          {RENEWAL_STAGES.map((stage) => {
            const cards = renewals.filter((renewal) => renewal.stage === stage);
            return (
              <section className="column" key={stage}>
                <h2>
                  {stage} <span>({cards.length})</span>
                </h2>
                {cards.map((renewal) => (
                  <article className="deal" key={renewal.id}>
                    <Link href={`/customers/${renewal.customerId}`}>
                      <strong>{renewal.customerName}</strong>
                    </Link>
                    <div className="money">{formatMoney(renewal.amount)}</div>
                    {renewal.commercialStep ? (
                      <p className="meta">
                        {renewal.commercialStep}
                        {renewal.commercialStepDate ? ` · ${formatDate(renewal.commercialStepDate)}` : ""}
                      </p>
                    ) : null}
                    <p className={renewal.renewalWindow === "Overdue" ? "meta overdue" : "meta"}>
                      {formatDate(renewal.renewalDate)} · {formatDays(renewal.daysToRenewal)}
                      {renewal.customerOwnerName ? ` · ${renewal.customerOwnerName}` : ""}
                    </p>
                    <div className="pills">
                      <Pill tone={riskTone(renewal.risk)}>{renewal.risk} risk</Pill>
                      <Pill>{renewal.forecast}</Pill>
                    </div>
                    <AutoForm action={updateRenewalStage} className="compact-select">
                      <input type="hidden" name="id" value={renewal.id} />
                      <select name="stage" defaultValue={renewal.stage} aria-label={`${renewal.customerName} stage`} key={`${renewal.id}-${renewal.stage}`}>
                        <Options values={RENEWAL_STAGES} />
                      </select>
                    </AutoForm>
                    <p>
                      <Link className="text-link" href={`/renewals/${renewal.id}`}>
                        Edit forecast
                      </Link>
                    </p>
                  </article>
                ))}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Account</th>
                <th>Date</th>
                <th>Days</th>
                <th>Amount</th>
                <th>Stage</th>
                <th>Risk</th>
                <th>Forecast</th>
              </tr>
            </thead>
            <tbody>
              {upcoming.length === 0 ? (
                <tr>
                  <td colSpan={7}>No open renewals are overdue or due within 90 days.</td>
                </tr>
              ) : null}
              {upcoming.map((renewal) => (
                <tr key={renewal.id}>
                  <td>
                    <Link href={`/customers/${renewal.customerId}?tab=renewal`}>{renewal.customerName}</Link>
                  </td>
                  <td>{formatDate(renewal.renewalDate)}</td>
                  <td className={renewal.daysToRenewal !== null && renewal.daysToRenewal < 0 ? "overdue" : undefined}>{formatDays(renewal.daysToRenewal)}</td>
                  <td className="money">{formatMoney(renewal.amount)}</td>
                  <td>{renewal.stage}</td>
                  <td>
                    <Pill tone={riskTone(renewal.risk)}>{renewal.risk}</Pill>
                  </td>
                  <td>
                    <Link href={`/renewals/${renewal.id}`}>{renewal.forecast}</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
    </>
  );
}
