// When does an order still need its survey?
//
// A survey exists to collect what the creator needs to fulfil an order:
// an address, a size, which cover. An order with nothing to ship that has
// already been fulfilled (its digital files delivered) has nothing left to
// collect, so it is settled whether or not the backer ever opened the
// survey. Counting those as "pending" told creators to chase people who
// already had everything, and the reminder job kept emailing them.
//
// One rule, used by the IndieKit stats, the backer list, the manual
// reminder action and the automated reminder job, so they cannot disagree.

const NO_SHIPPING = "NO_SHIPPING";

/** Nothing on the order needs posting: no physical tier, no physical add-on. */
export function isDigitalOnlyOrder(
  rewardShippingType: string | null | undefined,
  hasReward: boolean,
  addonShippingTypes: (string | null | undefined)[]
): boolean {
  const rewardShips = hasReward && rewardShippingType !== NO_SHIPPING;
  const addonShips = addonShippingTypes.some((t) => t !== NO_SHIPPING);
  return !rewardShips && !addonShips;
}

export function isFulfilled(fulfillmentStatus: string | null | undefined): boolean {
  return fulfillmentStatus === "SHIPPED" || fulfillmentStatus === "DELIVERED";
}

/** A digital-only order that has been fulfilled has nothing left to ask. */
export function surveyNotNeeded(digitalOnly: boolean, fulfillmentStatus: string | null | undefined): boolean {
  return digitalOnly && isFulfilled(fulfillmentStatus);
}
