import { createOrderSupportTools } from './tools.js';
import { classifySupportQuestion } from './provider.js';

function classifyDelay(status, assignment, tracking) {
  if (status.status === 'READY' && assignment.dispatch_status === 'NO_RIDERS') {
    return {
      certainty: 'confirmed_condition',
      reasons: [{
        code: 'NO_ELIGIBLE_RIDER',
        certainty: 'confirmed',
        explanation: 'The most recent dispatch search found no eligible rider.',
      }],
    };
  }

  if (status.status === 'READY' && !assignment.assigned) {
    return {
      certainty: 'possible',
      reasons: [{
        code: 'RIDER_NOT_ASSIGNED',
        certainty: 'possible',
        explanation: 'A rider has not been assigned to this ready order; this may delay pickup.',
      }],
    };
  }

  if (
    ['READY', 'PICKED_UP'].includes(status.status)
    && assignment.assigned
    && tracking.location_status === 'unavailable'
  ) {
    return {
      certainty: 'possible',
      reasons: [{
        code: 'RIDER_LOCATION_UNAVAILABLE',
        certainty: 'possible',
        explanation: 'No fresh rider location is available; this limits tracking but does not prove a delivery delay.',
      }],
    };
  }

  return {
    certainty: 'unknown',
    reasons: [],
  };
}

function whereAnswer(status, assignment, tracking) {
  const parts = [`Your order is currently ${status.status}.`];
  parts.push(
    assignment.assigned
      ? 'A rider has been assigned.'
      : 'A rider has not been assigned yet.',
  );

  if (tracking.rider_location) {
    parts.push(
      `The rider's latest available location is latitude ${tracking.rider_location.latitude}, longitude ${tracking.rider_location.longitude}.`,
    );
  } else if (assignment.assigned) {
    parts.push('The rider location is currently unavailable.');
  }

  if (tracking.eta) {
    parts.push(
      `Estimated time for the rider to reach the restaurant is ${tracking.eta.estimated_minutes} minutes; this is a straight-line estimate.`,
    );
  } else {
    parts.push('An ETA is currently unavailable.');
  }

  return parts.join(' ');
}

function whyAnswer(status, delayClassification) {
  const confirmedReason = delayClassification.reasons.find(
    (reason) => reason.certainty === 'confirmed',
  );
  if (confirmedReason) {
    return `Your order is currently ${status.status}. Confirmed operational condition: ${confirmedReason.explanation} This may contribute to a delay, but does not establish the only cause.`;
  }

  const possibleReason = delayClassification.reasons[0];
  if (possibleReason) {
    return `Your order is currently ${status.status}. Possible contributor: ${possibleReason.explanation} This is not confirmation of the delay's cause.`;
  }

  return `Your order is currently ${status.status}. No confirmed delay reason is available in the recorded order data, so I can't determine why it may be late.`;
}

export async function answerSupportQuestion(actor, { orderId, question }) {
  const tools = createOrderSupportTools(orderId, actor);
  const [
    status,
    assignment,
    tracking,
    events,
  ] = await Promise.all([
    tools.get_order_status(),
    tools.get_rider_assignment(),
    tools.get_tracking_information(),
    tools.get_order_events(),
  ]);

  const intent = await classifySupportQuestion(question);
  const delayClassification = classifyDelay(status, assignment, tracking);
  const answer = intent === 'WHY'
    ? whyAnswer(status, delayClassification)
    : intent === 'GENERAL'
      ? `I can help with your order progress. ${whereAnswer(status, assignment, tracking)}`
      : whereAnswer(status, assignment, tracking);

  return {
    order_id: orderId,
    intent,
    answer,
    facts: {
      status: status.status,
      status_updated_at: status.updated_at,
      rider_assigned: assignment.assigned,
      rider_location: tracking.rider_location,
      eta: tracking.eta,
      recent_events: events,
    },
    delay_classification: delayClassification,
  };
}
