const channelPrefix = 'tomato-live:tracking:orders:';
const channelPattern = `${channelPrefix}*`;

export function orderTrackingChannel(orderId) {
  return `${channelPrefix}${orderId}`;
}

export function createTrackingHub(createSubscriber) {
  const listenersByOrder = new Map();
  const closeStreams = new Set();
  let subscriber;
  let startPromise;
  let hasConnected = false;

  function reportToOrderListeners(eventName, data) {
    for (const listeners of listenersByOrder.values()) {
      for (const listener of listeners) {
        try {
          listener(eventName, data);
        } catch (error) {
          console.error('Order tracking listener failed:', error.message);
        }
      }
    }
  }

  function parsePatternMessage(pattern, channel, message) {
    if (pattern !== channelPattern || !channel.startsWith(channelPrefix)) {
      return;
    }

    let data;
    try {
      data = JSON.parse(message);
    } catch (error) {
      console.error('Invalid order tracking message received:', error.message);
      return;
    }

    const orderId = channel.slice(channelPrefix.length);
    const listeners = listenersByOrder.get(orderId);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(data.event, data.payload);
      } catch (error) {
        console.error('Order tracking listener failed:', error.message);
      }
    }
  }

  function ensureSubscriber() {
    if (subscriber) {
      return subscriber;
    }

    subscriber = createSubscriber();
    subscriber.on('pmessage', parsePatternMessage);
    subscriber.on('error', (error) => {
      console.error(`Tracking Redis subscriber error (${error.code ?? error.name})`);
      reportToOrderListeners('tracking_error', {
        message: 'Realtime updates are temporarily unavailable',
      });
    });
    subscriber.on('ready', () => {
      if (hasConnected) {
        reportToOrderListeners('tracking_reconnected', { status: 'connected' });
      }
      hasConnected = true;
    });
    return subscriber;
  }

  async function subscribe(orderId, listener) {
    const listeners = listenersByOrder.get(orderId) ?? new Set();
    listeners.add(listener);
    listenersByOrder.set(orderId, listeners);

    try {
      const activeSubscriber = ensureSubscriber();
      if (activeSubscriber.status !== 'ready') {
        await new Promise((resolve, reject) => {
          const onReady = () => {
            activeSubscriber.off('error', onError);
            resolve();
          };
          const onError = (error) => {
            activeSubscriber.off('ready', onReady);
            reject(error);
          };

          activeSubscriber.once('ready', onReady);
          activeSubscriber.once('error', onError);
        });
      }

      if (!startPromise) {
        startPromise = activeSubscriber.psubscribe(channelPattern).catch((error) => {
          startPromise = undefined;
          throw error;
        });
      }
      await startPromise;
    } catch (error) {
      removeListener(orderId, listener);
      throw error;
    }

    return () => removeListener(orderId, listener);
  }

  function removeListener(orderId, listener) {
    const listeners = listenersByOrder.get(orderId);
    if (!listeners) {
      return;
    }
    listeners.delete(listener);
    if (listeners.size === 0) {
      listenersByOrder.delete(orderId);
    }
  }

  function registerStreamCloser(close) {
    closeStreams.add(close);
    return () => closeStreams.delete(close);
  }

  function listenerCount(orderId) {
    return listenersByOrder.get(orderId)?.size ?? 0;
  }

  function closeAllStreams() {
    for (const close of [...closeStreams]) {
      close();
    }
  }

  async function close() {
    closeAllStreams();
    if (subscriber && subscriber.status !== 'end') {
      await subscriber.quit();
    }
    subscriber = undefined;
    startPromise = undefined;
    hasConnected = false;
    listenersByOrder.clear();
  }

  return {
    subscribe,
    registerStreamCloser,
    listenerCount,
    closeAllStreams,
    close,
  };
}
